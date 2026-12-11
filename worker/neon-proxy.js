/**
 * Seli — Cloudflare Worker  (neon-proxy.js)
 *
 * Uses the ORIGINAL Neon connection approach that was working before:
 *   POST https://{host}/sql
 *   Authorization: Bearer {NEON_API_KEY}
 *   Neon-Connection-String: postgresql://{role}@{host}/{db}
 *
 * Secrets needed (wrangler secret put):
 *   NEON_CONNECTION_STRING   full postgresql:// URL (used to extract host/db/role)
 *   NEON_API_KEY             Neon API key (napi_xxxx...)
 *   ALPACA_KEY
 *   ALPACA_SECRET
 *   STRIPE_SECRET_KEY        sk_live_... / sk_test_...
 *   STRIPE_WEBHOOK_SECRET    whsec_... — from the Stripe Dashboard webhook endpoint
 *   STRIPE_PRICE_PRO         price_... for the $11.99/mo Pro plan (the only
 *                            recurring plan — the $39.99 data export is a
 *                            one-time PaymentIntent, no Price object needed)
 *   STRIPE_PRICE_PRO_ANNUAL  price_... for Pro at $69/year (a yearly price on
 *                            the same Pro product). Optional: until it's set,
 *                            checkout offers monthly only.
 *   CLERK_SECRET_KEY         sk_live_... / sk_test_... — used to mirror plan
 *                            status into Clerk publicMetadata after webhook events
 *   CLERK_JWKS_URL           https://<your-clerk-domain>/.well-known/jwks.json
 *                            — from the PRODUCTION Clerk instance, not Dev
 *   CLERK_WEBHOOK_SECRET     whsec_... — from the Clerk Dashboard's webhook
 *                            endpoint config (Configure > Webhooks), for the
 *                            user.deleted event specifically. This is a
 *                            SEPARATE secret from STRIPE_WEBHOOK_SECRET even
 *                            though both start with whsec_ — Clerk and
 *                            Stripe each issue their own.
 *   SENTRY_DSN               From your Sentry project's settings — error
 *                            monitoring for this Worker (see the withSentry
 *                            wrapper below).
 *
 * Requires `npm install stripe @sentry/cloudflare` in this Worker's
 * package.json. Stripe's SDK runs on Workers via createFetchHttpClient()/
 * createSubtleCryptoProvider(), no Node-specific APIs needed. @sentry/
 * cloudflare DOES need the nodejs_compat compatibility flag set in
 * wrangler.toml/wrangler.json — the SDK won't work without it. As of
 * mid-2025, Cloudflare removed the old zero-code "click to enable" Sentry
 * dashboard integration entirely; this explicit SDK wrapper is the current,
 * correct way to do this, not a fallback.
 */

import { sqlVal } from './lib/sql.js';
import { verifyClerkWebhook } from './lib/clerk-webhook.js';
import { encryptSecret, decryptSecret } from './lib/crypto.js';
import { computeSignature } from './lib/snaptrade-sign.js';
import { handleBlogReview } from './lib/blog.js';
import { handleResearch, refreshLeaderboards, ensureLeaderboards } from './lib/research.js';
import { handlePublic, forgetBlog } from './lib/public.js';
import { sendEmail, dataExportEmail, proWelcomeEmail, testEmail } from './lib/email.js';
import * as Sentry from '@sentry/cloudflare';
// ── Streaming ZIP writer — Archive Utility compatible ─────────────────────
// Streams each file directly from R2 without buffering the entire file in
// memory. Computes CRC-32 incrementally while writing, then appends a data
// descriptor WITH the 4-byte signature (0x08074b50) that macOS Archive
// Utility requires. Keeps memory usage proportional to chunk size (~64KB),
// not file size (~45MB per year CSV).

// CRC-32 lookup table (standard polynomial 0xEDB88320)
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c;
}
function crc32update(buf, prev = 0xFFFFFFFF) {
  let c = prev;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return c;
}
function crc32final(c) { return (c ^ 0xFFFFFFFF) >>> 0; }

// Write a streaming ZIP directly to a WritableStream writer.
// Each entry is either:
//   { name, r2Key, env }        — fetched just-in-time from R2 and streamed
//   { name, chunks: [...] }     — pre-built data (for cutoff year)
// Fetching just-in-time is critical: R2 object body streams expire after
// a few seconds of inactivity, so fetching 17 objects upfront and streaming
// them sequentially causes the later objects to ERR_CONNECTION_CLOSED.
// Build a ZIP from entries and upload to R2 using multipart upload.
// R2 rejects streams with unknown length, so we buffer into 10MB parts
// and upload them individually. Last part can be smaller than 5MB.
const ZIP_PART_SIZE = 10 * 1024 * 1024;

async function buildZipToR2(env, r2Key, zipEntries) {
  const upload = await env.EXPORT_SNAPSHOTS.createMultipartUpload(r2Key, {
    httpMetadata: { contentType: 'application/zip' },
  });

  let buffer = [];
  let bufLen = 0;
  let partNum = 1;
  const parts = [];

  const multipartWriter = {
    async write(chunk) {
      buffer.push(chunk);
      bufLen += chunk.length;
      if (bufLen >= ZIP_PART_SIZE) {
        const merged = concatBuffers(buffer, bufLen);
        const part = await upload.uploadPart(partNum, merged);
        parts.push(part);
        partNum++;
        buffer = [];
        bufLen = 0;
      }
    },
    async close() {
      if (bufLen > 0) {
        const merged = concatBuffers(buffer, bufLen);
        const part = await upload.uploadPart(partNum, merged);
        parts.push(part);
      }
      await upload.complete(parts);
    }
  };

  await writeStreamingZip(zipEntries, multipartWriter);
}

function concatBuffers(chunks, totalLen) {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(totalLen);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

// Copy an R2 object to a new key using multipart upload (~10MB memory).
// Used to freeze a snapshot of the full ZIP at purchase time.
async function copyR2Object(env, srcKey, destKey) {
  const src = await env.EXPORT_SNAPSHOTS.get(srcKey);
  if (!src) return false;
  const upload = await env.EXPORT_SNAPSHOTS.createMultipartUpload(destKey, {
    httpMetadata: { contentType: 'application/zip' },
  });
  const reader = src.body.getReader();
  const parts = [];
  let buffer = [];
  let bufLen = 0;
  let partNum = 1;
  const PART_SIZE = 10 * 1024 * 1024;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer.push(value);
    bufLen += value.length;
    if (bufLen >= PART_SIZE) {
      const merged = concatBuffers(buffer, bufLen);
      const part = await upload.uploadPart(partNum, merged);
      parts.push(part);
      partNum++;
      buffer = [];
      bufLen = 0;
    }
  }
  if (bufLen > 0) {
    const merged = concatBuffers(buffer, bufLen);
    const part = await upload.uploadPart(partNum, merged);
    parts.push(part);
  }
  await upload.complete(parts);
  return true;
}

// Two-pass ZIP writer — Archive Utility compatible, low memory.
// Pass 1: stream each file to compute CRC-32 and size (no buffering).
// Pass 2: write local file header (with CRC/size), then stream data.
// Two R2 reads per file but memory stays at ~64KB per chunk.
async function writeStreamingZip(entries, writerStream) {
  const enc = new TextEncoder();
  const centralDir = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    let crc, size;

    if (entry.r2Key) {
      // Pass 1: compute CRC and size by streaming
      const obj1 = await entry.env.EXPORT_SNAPSHOTS.get(entry.r2Key);
      if (!obj1) continue;
      let c = 0xFFFFFFFF;
      let sz = 0;
      const reader1 = obj1.body.getReader();
      while (true) {
        const { done, value } = await reader1.read();
        if (done) break;
        for (let i = 0; i < value.length; i++) c = CRC_TABLE[(c ^ value[i]) & 0xFF] ^ (c >>> 8);
        sz += value.length;
      }
      crc = (c ^ 0xFFFFFFFF) >>> 0;
      size = sz;
    } else if (entry.chunks) {
      // Pre-built chunks — compute CRC from them (already in memory)
      let c = 0xFFFFFFFF;
      let sz = 0;
      for (const chunk of entry.chunks) {
        for (let i = 0; i < chunk.length; i++) c = CRC_TABLE[(c ^ chunk[i]) & 0xFF] ^ (c >>> 8);
        sz += chunk.length;
      }
      crc = (c ^ 0xFFFFFFFF) >>> 0;
      size = sz;
    } else {
      continue;
    }

    // Write local file header with CRC and sizes — NO bit 3, NO data descriptor
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);
    await writerStream.write(lfh);

    // Pass 2: stream the data
    if (entry.r2Key) {
      const obj2 = await entry.env.EXPORT_SNAPSHOTS.get(entry.r2Key);
      if (obj2) {
        const reader2 = obj2.body.getReader();
        while (true) {
          const { done, value } = await reader2.read();
          if (done) break;
          await writerStream.write(value);
        }
      }
    } else if (entry.chunks) {
      for (const chunk of entry.chunks) {
        await writerStream.write(chunk);
      }
    }

    centralDir.push({ nameBytes, crc, size, offset });
    offset += lfh.length + size;
  }

  // Central directory
  const cdOffset = offset;
  let cdSize = 0;
  for (const e of centralDir) {
    const cdh = new Uint8Array(46 + e.nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, e.crc, true);
    cv.setUint32(20, e.size, true);
    cv.setUint32(24, e.size, true);
    cv.setUint16(28, e.nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, e.offset, true);
    cdh.set(e.nameBytes, 46);
    await writerStream.write(cdh);
    cdSize += cdh.length;
  }

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, centralDir.length, true);
  ev.setUint16(10, centralDir.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);
  ev.setUint16(20, 0, true);
  await writerStream.write(eocd);
  await writerStream.close();
}

const ALLOWED_ORIGINS = new Set([
  'https://seli.app',
  'https://www.seli.app',
  'https://seli-dgu.pages.dev',
  'https://beastly585.github.io',
]);
// Local development: add 'http://localhost:5173' back above if you run the
// site locally against the production Worker.
// Cloudflare Pages preview builds (<hash>.seli-dgu.pages.dev) count as ours too,
// so a preview deploy can sign in without being added here by hand.
const isAllowedOrigin = o => !!o && (ALLOWED_ORIGINS.has(o) || /^https:\/\/[a-z0-9-]+\.seli-dgu\.pages\.dev$/.test(o));

const workerHandler = {
  // Runs on a frequent cron schedule (needs [triggers] crons in
  // wrangler.toml — see continueSnapshotBuild's own comment). Each call
  // does one small, bounded increment of work and returns — safe to run
  // as often as every minute on Workers Free, since it's a cheap no-op
  // once the snapshot is caught up. No browser is waiting on any of this.
  async scheduled(event, env, ctx) {
    // Cron work can legitimately run long queries; give it 10 minutes
    // instead of the 45s visitor-request limit in neonFetch.
    env = { ...env, NEON_TIMEOUT_MS: 600_000 };
    // The */4 cron starts the GitHub runs. It no longer keeps Neon awake by
    // default: Neon bills for every minute it's awake and sleeps after ~5
    // idle minutes, and pinging it every 4 minutes from 7am to 9pm on
    // weekdays was most of the bill. Public pages come from the edge copy
    // (edge/seo.js), so visitors don't wait on a sleeping database; a
    // signed-in page after a quiet stretch waits about half a second while
    // it wakes. The ingest runs wake it on their own schedule.
    // KEEP_WARM (optional Worker variable) brings the ping back:
    //   'market'  weekdays 9am to 4:30pm Eastern
    //   'day'     weekdays 7am to 9pm Eastern (the old default)
    //   'always'  around the clock
    if (event.cron === '*/4 * * * *') {
      // Keep-alive ping removed — Neon sleeps when idle to save on billing.
      // Set the KEEP_WARM Worker variable to bring it back if needed
      // ('market', 'day', or 'always' — see shouldKeepWarm).

      // Start the GitHub ingest and email runs on time.
      try {
        const started = await dispatchScheduled(env, new Date(event.scheduledTime || Date.now()));
        if (started) console.log('[Scheduled] dispatched:', started);
      } catch (e) {
        console.error('[Scheduled] dispatch failed:', e.message);
      }
      // Dead-man's switch: once a day, at the first tick after 2pm ET, check
      // that Form 4, House and Senate data are all still arriving.
      try {
        const t = new Date(event.scheduledTime || Date.now());
        const et = new Date(t.toLocaleString('en-US', { timeZone: 'America/New_York' }));
        if (et.getHours() === 14 && et.getMinutes() < 4) await checkIngestionHealth(env, t);
      } catch (e) {
        console.error('[Scheduled] ingestion health check threw:', String(e), e?.stack?.slice(0, 500));
      }
      // Fill in at most one missing/stale saved leaderboard, once an hour
      // (not every 4 minutes: the 6am cron rebuilds all of them, and if a
      // save ever failed this would rerun a heavy query, and keep the
      // database awake, every tick around the clock).
      if (new Date(event.scheduledTime || Date.now()).getUTCMinutes() < 4) try {
        const built = await ensureLeaderboards(env, neonFetch, sqlVal);
        if (built) console.log('[Scheduled] leaderboard built:', built);
      } catch (e) {
        console.error('[Scheduled] leaderboard ensure failed:', e.message);
      }
      return;
    }

    // Daily 6am cron — snapshot, CSV, health check
    console.log('[Scheduled] tick start');
    try {
      const snapResult = await continueSnapshotBuild(env);
      console.log('[Scheduled] snapshot:', JSON.stringify(snapResult).slice(0, 300));
    } catch (e) {
      console.error('[Scheduled] snapshot threw:', String(e), e?.stack?.slice(0, 500));
    }
    try {
      const csvResult = await buildExportCSV(env);
      console.log('[Scheduled] csv:', JSON.stringify(csvResult).slice(0, 300));
    } catch (e) {
      console.error('[Scheduled] csv threw:', String(e), e?.stack?.slice(0, 500));
    }

    // Ensure the pre-built ZIP exists — if CSVs are current but the ZIP
    // was never built (first deploy, or the build step was added after
    // the CSVs were already written), build it now from existing CSVs.
    try {
      const zipExists = await env.EXPORT_SNAPSHOTS.head('csv-export/full-export.zip');
      if (!zipExists) {
        const manifestObj = await env.EXPORT_SNAPSHOTS.get(CSV_MANIFEST_KEY);
        if (manifestObj) {
          const manifest = JSON.parse(await manifestObj.text());
          const years = (manifest.years || []).sort((a, b) => Number(a.year) - Number(b.year));
          if (years.length > 0) {
            console.log(`[Scheduled] ZIP missing but ${years.length} CSVs exist — building ZIP now`);
            const zipEntries = years.map(y => ({
              name: `seli_insider_trades_${y.year}.csv`,
              r2Key: `${CSV_EXPORT_PREFIX}${y.year}.csv`,
              env,
            }));
            if (manifest.undatedRows > 0) {
              zipEntries.push({ name: 'seli_insider_trades_undated.csv', r2Key: `${CSV_EXPORT_PREFIX}unknown.csv`, env });
            }
            await buildZipToR2(env, 'csv-export/full-export.zip', zipEntries);
            console.log('[Scheduled] ZIP built successfully from existing CSVs');
          }
        }
      } else {
        console.log('[Scheduled] ZIP already exists, skipping rebuild');
      }
    } catch (e) {
      console.error('[Scheduled] ZIP check/build threw:', String(e), e?.stack?.slice(0, 500));
    }
    // Global search reads public.search_entities; refresh it daily so new
    // tickers and insiders become searchable. CONCURRENTLY keeps search
    // working during the refresh (needs the unique index in the migration).
    try {
      await neonFetch(env, 'REFRESH MATERIALIZED VIEW CONCURRENTLY public.search_entities');
      console.log('[Scheduled] search_entities refreshed');
    } catch (e) {
      console.error('[Scheduled] search_entities refresh failed:', e.message);
    }
    // Rebuild and save every leaderboard version so visitors read a saved copy
    // instead of waiting 5-10s on the live query.
    try {
      const lb = await refreshLeaderboards(env, neonFetch, sqlVal);
      console.log('[Scheduled] leaderboards rebuilt:', JSON.stringify(lb));
    } catch (e) {
      console.error('[Scheduled] leaderboard rebuild threw:', e.message);
    }
    try {
      const pruned = await prunePortfolioLinks(env);
      console.log('[Scheduled] brokerage cleanup:', JSON.stringify(pruned));
    } catch (e) {
      console.error('[Scheduled] brokerage cleanup threw:', e.message);
    }
    // The ingestion health check moved to the */4 branch (once a day at
    // 2pm ET); at 6am UTC it could never run.
    try {
      await checkCongressHealth(env);
    } catch (e) {
      console.error('[Scheduled] congress health check threw:', String(e));
    }
    console.log('[Scheduled] tick done');
  },

  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    // Top-level safety net — nothing before this existed. Every other
    // try/catch in this file is scoped to an individual route handler; if
    // something throws in the auth check, the rate limiter, or anywhere
    // in dispatch BEFORE reaching a route's own code, none of that
    // handling would ever run. Sentry's wrapper around this whole object
    // reports errors, it doesn't suppress them, so an uncaught throw here
    // still surfaces to the platform as a bare crash — which is exactly
    // what an opaque 1101 with no CORS headers and no message looks like.
    // This guarantees a real, readable JSON error instead, regardless of
    // where in the pipeline the actual problem turns out to be.
    try {
      return await handleFetchInner(request, env, origin, ctx);
    } catch (e) {
      console.error('[Worker] UNCAUGHT top-level exception:', e.message, e.stack?.slice(0, 800));
      // Never leak internal error details to the client — log the real
      // message above (visible in wrangler tail / Sentry), return generic.
      return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
    }
  },
};

async function handleFetchInner(request, env, origin, ctx) {
    // CORS preflight
    if (request.method === 'OPTIONS') {
      return corsResponse(null, 204, origin, env);
    }

    const url = new URL(request.url);

    // ── Stripe webhook — MUST run before origin/auth checks below.        ──
    // Stripe's requests have no Origin header we'd recognize and no
    // X-API-Key/Clerk JWT — its own signature (verified inside the handler
    // against the raw, unparsed body) IS the auth check for this route.
    if (url.pathname === '/stripe/webhook' && request.method === 'POST') {
      return handleStripeWebhook(request, env);
    }

    // ── Clerk webhook — same reasoning as Stripe's above. Clerk's requests
    // arrive via Svix with svix-* headers, not an Origin or X-API-Key/JWT
    // we'd recognize, and the Svix signature verified inside the handler
    // IS this route's auth check.
    if (url.pathname === '/clerk/webhook' && request.method === 'POST') {
      return handleClerkWebhook(request, env);
    }

    // ── Email unsubscribe. Public on purpose: it's hit from inbox links
    // (GET, shows a confirm page) and from Gmail/Yahoo's one-click
    // List-Unsubscribe-Post (POST, no Origin, no JWT). The HMAC token in
    // the query string IS the auth. Has to sit above the origin check and
    // the JWT check below, same reasoning as the two webhooks above.
    if (url.pathname === '/email/unsubscribe') {
      return handleEmailUnsubscribe(request, env, url);
    }

    // ── Blog review (from the draft email). Opened from an inbox, so no
    // Origin or JWT; the per-post review token in the link IS the auth. GET
    // shows Publish / Reject buttons, only the POST changes anything.
    if (url.pathname === '/blog/review') {
      return handleBlogReview(request, env, url, { neonFetch, sqlVal, forgetBlog });
    }

    // Allow GET and POST
    if (request.method !== 'POST' && request.method !== 'GET') {
      return corsResponse({ error: 'Method not allowed' }, 405, origin, env);
    }

    // Origin check — only in prod (when secrets are set)
    const isProd = !!(env.NEON_API_KEY || env.NEON_CONNECTION_STRING);
    if (isProd && origin && !isAllowedOrigin(origin)) {
      return corsResponse({ error: 'Origin not allowed' }, 403, origin, env);
    }

    // ── Unauthenticated CSV checkout — creates a Stripe Checkout Session
    // for the $39.99 data export without requiring a Seli account. Stripe
    // handles email collection, payment, and receipt. After payment, the
    // user is redirected to /purchase-complete?session_id={CHECKOUT_SESSION_ID}.
    if (url.pathname === '/checkout/csv' && request.method === 'POST') {
      return handleGuestCSVCheckout(request, env, origin);
    }

    // ── Guest CSV download — verifies a Stripe Checkout Session or
    // Payment Intent and serves the ZIP. No auth required; the session_id
    // or order_id+email IS the proof of purchase.
    if (url.pathname === '/checkout/csv-download' && request.method === 'POST') {
      return handleGuestCSVDownload(request, env, origin, ctx);
    }

    // Auth check — accepts either:
    //   Phase 1: X-API-Key header (current)
    //   Phase 2: Authorization: Bearer <Clerk JWT> (once CLERK_JWKS_URL secret is set)
    // Both work simultaneously during migration — no flag day needed.
    //
    // /public/data-stats is exempt — it was built specifically to require no
    // auth at all (a signed-out landing-page visitor has no Clerk token and
    // must never receive WORKER_API_KEY), but this blanket check runs before
    // the route dispatch even happens, so the route's own "no auth required"
    // design never mattered — every request to it was rejected here first,
    // before ever reaching handlePublicDataStats. That's what caused the 401.
    // Everything under /public/ is signed-out by design: data-stats for the
    // landing page, and the read-only SEO pages (worker/lib/research.js).
    if ((env.WORKER_API_KEY || env.CLERK_JWKS_URL) && !url.pathname.startsWith('/public/')) {
      const authHeader  = request.headers.get('Authorization') || '';
      const apiKey      = request.headers.get('X-API-Key') || '';

      // Try Clerk JWT first if configured
      if (env.CLERK_JWKS_URL && authHeader.startsWith('Bearer ')) {
        const token = authHeader.slice(7);
        const valid = await verifyClerkJWT(token, env.CLERK_JWKS_URL).catch(e => {
          // This was previously a silent .catch(() => false) — meaning
          // every JWT failure (expired, key-rotation mismatch, malformed
          // token, JWKS fetch failure) looked identical from the outside:
          // just a bare 401 with no way to tell which one it actually
          // was. Logged here so wrangler tail shows the real reason.
          console.error('[Worker] Clerk JWT verification failed:', e.message);
          return false;
        });
        if (!valid) return corsResponse({ error: 'Invalid token' }, 401, origin, env);
        // JWT valid — proceed
      } else if (env.WORKER_API_KEY) {
        // Fall back to API key
        const expected = env.WORKER_API_KEY;
        let diff = apiKey.length !== expected.length ? 1 : 0;
        for (let i = 0; i < Math.max(apiKey.length, expected.length); i++) {
          diff |= (apiKey.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
        }
        if (diff !== 0) return corsResponse({ error: 'Unauthorized' }, 401, origin, env);
      } else {
        return corsResponse({ error: 'Unauthorized' }, 401, origin, env);
      }
    }

    // ── Rate limiting ─────────────────────────────────────────────────────
    // Keyed on the connecting IP rather than the authenticated user, so it
    // covers /public/data-stats too — the one route that skips the auth
    // check above by design (signed-out landing page visitors), and
    // therefore the most exposed to scripted abuse since it needs no
    // credential at all to hit repeatedly.
    //
    // env.RATE_LIMITER only exists once the binding below is added to
    // wrangler.toml and deployed — until then this silently no-ops rather
    // than breaking every request, so this code can ship now and start
    // enforcing the moment the binding is actually provisioned:
    //
    //   [[unsafe.bindings]]
    //   name = "RATE_LIMITER"
    //   type = "ratelimit"
    //   namespace_id = "1001"
    //   simple = { limit = 600, period = 60 }
    //
    // The site's own page renderer (functions/, edge/seo.js) calls in from
    // Cloudflare's network, so every visitor and crawler would share one IP
    // bucket. It proves itself with EDGE_KEY and skips the limit; its results
    // are cached anyway.
    const fromEdge = env.EDGE_KEY && request.headers.get('X-Seli-Edge') === env.EDGE_KEY;
    if (env.RATE_LIMITER && !fromEdge) {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      try {
        const { success } = await env.RATE_LIMITER.limit({ key: ip });
        if (!success) {
          return corsResponse({ error: 'Too many requests — slow down and try again in a moment.' }, 429, origin, env);
        }
      } catch (e) {
        // A rate-limiter failure should never be the reason a real request
        // fails — log it and let the request through rather than turning
        // an infra hiccup into an outage.
        console.error('[Worker] Rate limiter check failed, allowing request:', e.message);
      }
    }

    // ── Public, signed-out pages: stock, insider, Congress and insider-buying
    // views plus sitemaps. Read-only, free-plan window, cached. Used by the
    // site's Pages Functions (what Google sees) and signed-out visitors.
    if (url.pathname.startsWith('/public/') && url.pathname !== '/public/data-stats') {
      return handlePublic(request, env, origin, url, { corsHeaders, neonFetch, sqlVal });
    }

    // ── Billing routes ───────────────────────────────────────────────────
    if (url.pathname === '/billing/create-subscription') {
      return handleCreateSubscription(request, env, origin);
    }
    if (url.pathname === '/billing/create-data-purchase') {
      return handleCreateDataPurchase(request, env, origin);
    }
    if (url.pathname === '/billing/cancel') {
      return handleCancelSubscription(request, env, origin);
    }
    if (url.pathname === '/billing/reactivate') {
      return handleReactivateSubscription(request, env, origin);
    }
    if (url.pathname === '/billing/status') {
      return handleBillingStatus(request, env, origin);
    }
    if (url.pathname === '/billing/portal') {
      return handleBillingPortal(request, env, origin);
    }

    // ── Watchlist routes ───────────────────────────────────────────────────
    if (url.pathname === '/watchlist') {
      return handleWatchlist(request, env, origin);
    }

    // ── Beta feedback ─────────────────────────────────────────────────────
    if (url.pathname === '/feedback') {
      return handleFeedback(request, env, origin);
    }

    // ── Notification preferences ─────────────────────────────────────────
    if (url.pathname === '/prefs') {
      return handlePrefs(request, env, origin);
    }
    if (url.pathname === '/prefs/test-email') {
      return handleTestEmail(request, env, origin);
    }
    // Weekly digest on/off for ANY signed-in user (free included). The full
    // /prefs POST stays Pro-only; this only ever touches weekly_digest.
    if (url.pathname === '/prefs/digest') {
      return handleDigestToggle(request, env, origin);
    }
    // Marks onboarding done (or skipped) and records the digest choice.
    if (url.pathname === '/onboard/complete') {
      return handleOnboardComplete(request, env, origin);
    }

    // ── SnapTrade — real per-user portfolio linking ──────────────────────
    // The old /portfolio route (a single shared Alpaca key returning the
    // same data regardless of who called it, with zero authentication)
    // has been removed — it was dead from the frontend's perspective once
    // this was wired in, and its lack of auth meant it stayed live and
    // reachable by anyone who found the URL. Confirmed via grep that
    // nothing in the frontend called it before removing it here.
    if (url.pathname === '/snaptrade/connect') {
      return handleSnapTradeConnect(request, env, origin);
    }
    if (url.pathname === '/snaptrade/confirm') {
      return handleSnapTradeConfirm(request, env, origin);
    }
    if (url.pathname === '/snaptrade/status') {
      return handleSnapTradeStatus(request, env, origin);
    }
    if (url.pathname === '/snaptrade/disconnect') {
      return handleSnapTradeDisconnect(request, env, origin);
    }
    if (url.pathname === '/snaptrade/positions') {
      return handleSnapTradePositions(request, env, origin);
    }
    if (url.pathname === '/snaptrade/performance') {
      return handleSnapTradePerformance(request, env, origin);
    }
    if (url.pathname === '/internal/portfolio-tickers-batch') {
      return handlePortfolioTickersBatch(request, env, origin);
    }
    if (url.pathname === '/public/data-stats') {
      return handlePublicDataStats(request, env, origin);
    }
    // ── Full data export — gated on actually having paid for it ──────────
    // Previously, "Export CSV" was a large query sent through the same
    // generic /query passthrough every other page already uses for normal
    // browsing — nothing there checked whether the caller had bought
    // export access, only the frontend button's own visibility did. Anyone
    // signed in, Pro or not, purchased or not, could replay the exact same
    // request directly and get it for free. This route is the actual gate:
    // it runs before any query executes, not after.
    // /export and /export/snapshot took client-supplied SELECT columns and a
    // WHERE clause. The app no longer uses them, so they're switched off.
    if (url.pathname === '/export' || url.pathname === '/export/snapshot') {
      return corsResponse({ error: 'Gone' }, 410, origin, env);
    }
    // Snapshot-based export — serves nearly all of a large export from a
    // pre-built R2 file instead of pulling millions of rows live through
    // Neon on every single purchase. Only the last couple of days (the
    // part that genuinely hasn't been snapshotted yet) still needs a live
    // query, and that's small — a few thousand rows, not millions. This
    // is what actually removes the sustained-connection pressure that
    // kept causing 503s, rather than continuing to optimize how that
    // pressure gets applied.
    if (url.pathname === '/export/snapshot') {
      return handleExportSnapshot(request, env, origin);
    }
    // Pre-built CSV download — the production export path. Serves a single
    // file from R2 instead of streaming NDJSON parts through a TransformStream
    // and rebuilding XLSX client-side (which OOMs on any real device at this
    // dataset size).
    if (url.pathname === '/export/csv') {
      return handleCSVDownload(request, env, origin, ctx);
    }
    // TEMPORARY (again) — brought back specifically to burst through the
    // one-time initial historical catch-up faster than the 1-minute cron
    // floor allows. Remove once the first full build finishes (watch for
    // {"done":true} in the response, or filings-snapshot.meta.json
    // appearing in R2) — the cron alone is entirely sufficient for
    // ongoing daily increments after that.
    if (url.pathname === '/internal/build-snapshot-now') {
      const apiKey = request.headers.get('X-API-Key') || '';
      const expected = env.WORKER_API_KEY || '';
      let diff = (!expected || apiKey.length !== expected.length) ? 1 : 0;
      for (let i = 0; i < Math.max(apiKey.length, expected.length); i++) {
        diff |= (apiKey.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
      }
      if (diff !== 0) return corsResponse({ error: 'Unauthorized' }, 401, origin, env);
      const result = await continueSnapshotBuild(env);
      return corsResponse(result, result.ok ? 200 : 500, origin, env);
    }
    // Manual CSV build trigger — same auth as build-snapshot-now.
    if (url.pathname === '/internal/build-csv-now') {
      const apiKey = request.headers.get('X-API-Key') || '';
      const expected = env.WORKER_API_KEY || '';
      let diff = (!expected || apiKey.length !== expected.length) ? 1 : 0;
      for (let i = 0; i < Math.max(apiKey.length, expected.length); i++) {
        diff |= (apiKey.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
      }
      if (diff !== 0) return corsResponse({ error: 'Unauthorized' }, 401, origin, env);
      const result = await buildExportCSV(env);
      return corsResponse(result, result.ok ? 200 : 500, origin, env);
    }

    if (url.pathname === '/internal/build-zip-now') {
      const apiKey = request.headers.get('X-API-Key') || '';
      const expected = env.WORKER_API_KEY || '';
      let diff = (!expected || apiKey.length !== expected.length) ? 1 : 0;
      for (let i = 0; i < Math.max(apiKey.length, expected.length); i++) {
        diff |= (apiKey.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
      }
      if (diff !== 0) return corsResponse({ error: 'Unauthorized' }, 401, origin, env);

      const manifestObj = await env.EXPORT_SNAPSHOTS.get(CSV_MANIFEST_KEY);
      if (!manifestObj) return corsResponse({ error: 'No manifest — run CSV build first' }, 404, origin, env);
      const manifest = JSON.parse(await manifestObj.text());
      const years = (manifest.years || []).sort((a, b) => Number(a.year) - Number(b.year));
      if (!years.length) return corsResponse({ error: 'Manifest has no years' }, 404, origin, env);

      const zipEntries = years.map(y => ({
        name: `seli_insider_trades_${y.year}.csv`,
        r2Key: `${CSV_EXPORT_PREFIX}${y.year}.csv`,
        env,
      }));
      if (manifest.undatedRows > 0) {
        zipEntries.push({ name: 'seli_insider_trades_undated.csv', r2Key: `${CSV_EXPORT_PREFIX}unknown.csv`, env });
      }

      await buildZipToR2(env, 'csv-export/full-export.zip', zipEntries);

      const head = await env.EXPORT_SNAPSHOTS.head('csv-export/full-export.zip');
      return corsResponse({
        ok: true,
        years: years.length,
        zipSize: head?.size || 'unknown',
      }, 200, origin, env);
    }

    // ── Finnhub proxy — keeps the API key server-side ─────────────────────
    // The client used to call Finnhub directly with the key baked into the
    // JS bundle (via VITE_FINNHUB_API_KEY), meaning anyone could grab it
    // from dev tools and burn through the rate limit. These routes proxy
    // the two endpoints the app actually uses, so the key never leaves the
    // Worker. Requires FINNHUB_API_KEY as a Wrangler secret.
    if (url.pathname === '/finnhub/profile' && request.method === 'GET') {
      return handleFinnhubProfile(request, env, origin, url);
    }
    if (url.pathname === '/finnhub/metrics' && request.method === 'GET') {
      return handleFinnhubMetrics(request, env, origin, url);
    }
    if (url.pathname === '/finnhub/quote' && request.method === 'GET') {
      return handleFinnhubQuote(request, env, origin, url);
    }
    if (url.pathname === '/finnhub/company-news' && request.method === 'GET') {
      return handleFinnhubCompanyNews(request, env, origin, url);
    }
    if (url.pathname === '/finnhub/news' && request.method === 'GET') {
      return handleFinnhubGeneralNews(request, env, origin, url);
    }

    // ── Research pages: search, stock, insider, home feed, watchlist ────
    // Named read endpoints (worker/lib/research.js). The app no longer
    // builds SQL for these pages; see handleQuery below for the legacy path.
    if (url.pathname.startsWith('/api/')) {
      return handleResearch(request, env, origin, url, { corsResponse, verifiedUserId, isProServerSide, neonFetch, sqlVal });
    }

    // ── Legacy raw-SQL passthrough ───────────────────────────────────────
    // The app no longer sends SQL (every read goes through /api/*), so this is
    // off by default. It stays in the file only so you can flip it back on
    // during a deploy: set the ALLOW_RAW_SQL secret to 1, deploy the Worker,
    // deploy the site, then delete the secret. With it off, nobody can send
    // their own queries (skipping the free-plan window or running heavy scans).
    if (env.ALLOW_RAW_SQL !== '1') {
      return corsResponse({ error: 'Seli was just updated. Reload the page to get the latest version.' }, 410, origin, env);
    }
    return handleQuery(request, env, origin);
}

// ── Finnhub proxy handlers ────────────────────────────────────────────────
async function handleFinnhubProfile(request, env, origin, url) {
  const ticker = url.searchParams.get('symbol');
  if (!ticker || !/^[A-Z0-9.]{1,10}$/i.test(ticker)) {
    return corsResponse({ error: 'Invalid symbol' }, 400, origin, env);
  }
  if (!env.FINNHUB_API_KEY) {
    return corsResponse(null, 200, origin, env);
  }
  try {
    const r = await fetch(
      `https://finnhub.io/api/v1/stock/profile2?symbol=${encodeURIComponent(ticker.toUpperCase())}&token=${env.FINNHUB_API_KEY}`
    );
    const data = await r.json();
    return corsResponse(data, r.status, origin, env);
  } catch (e) {
    console.error('[Worker] Finnhub profile failed:', e.message);
    return corsResponse({ error: 'Finnhub request failed' }, 502, origin, env);
  }
}

async function handleFinnhubQuote(request, env, origin, url) {
  const ticker = url.searchParams.get('symbol');
  if (!ticker || !/^[A-Z0-9.^]{1,15}$/i.test(ticker)) {
    return corsResponse({ error: 'Invalid symbol' }, 400, origin, env);
  }
  if (!env.FINNHUB_API_KEY) return corsResponse(null, 200, origin, env);
  try {
    const r = await fetch(
      `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(ticker)}&token=${env.FINNHUB_API_KEY}`
    );
    const data = await r.json();
    return corsResponse(data, r.status, origin, env);
  } catch (e) {
    console.error('[Worker] Finnhub quote failed:', e.message);
    return corsResponse({ error: 'Finnhub request failed' }, 502, origin, env);
  }
}

async function handleFinnhubCompanyNews(request, env, origin, url) {
  const ticker = url.searchParams.get('symbol');
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!ticker || !/^[A-Z0-9.]{1,10}$/i.test(ticker)) {
    return corsResponse({ error: 'Invalid symbol' }, 400, origin, env);
  }
  if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return corsResponse({ error: 'Invalid date range' }, 400, origin, env);
  }
  if (!env.FINNHUB_API_KEY) return corsResponse([], 200, origin, env);
  try {
    const r = await fetch(
      `https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(ticker)}&from=${from}&to=${to}&token=${env.FINNHUB_API_KEY}`
    );
    const data = await r.json();
    return corsResponse(data, r.status, origin, env);
  } catch (e) {
    console.error('[Worker] Finnhub company-news failed:', e.message);
    return corsResponse([], 502, origin, env);
  }
}

async function handleFinnhubGeneralNews(request, env, origin, url) {
  if (!env.FINNHUB_API_KEY) return corsResponse([], 200, origin, env);
  try {
    const r = await fetch(
      `https://finnhub.io/api/v1/news?category=general&token=${env.FINNHUB_API_KEY}`
    );
    const data = await r.json();
    return corsResponse(data, r.status, origin, env);
  } catch (e) {
    console.error('[Worker] Finnhub general news failed:', e.message);
    return corsResponse([], 502, origin, env);
  }
}

async function handleFinnhubMetrics(request, env, origin, url) {
  const ticker = url.searchParams.get('symbol');
  if (!ticker || !/^[A-Z0-9.]{1,10}$/i.test(ticker)) {
    return corsResponse({ error: 'Invalid symbol' }, 400, origin, env);
  }
  if (!env.FINNHUB_API_KEY) {
    return corsResponse(null, 200, origin, env);
  }
  try {
    const r = await fetch(
      `https://finnhub.io/api/v1/stock/metric?symbol=${encodeURIComponent(ticker.toUpperCase())}&metric=all&token=${env.FINNHUB_API_KEY}`
    );
    const data = await r.json();
    return corsResponse(data, r.status, origin, env);
  } catch (e) {
    console.error('[Worker] Finnhub metrics failed:', e.message);
    return corsResponse({ error: 'Finnhub request failed' }, 502, origin, env);
  }
}

// The actual export — wraps workerHandler with Sentry's current Cloudflare
// Workers SDK. env is available here (unlike a static top-level Sentry.init
// call would allow), which matters since SENTRY_DSN is a per-environment
// Wrangler secret, not a value known at build time. If SENTRY_DSN isn't set
// yet, Sentry's own SDK no-ops rather than throwing — this doesn't need to
// be conditional on our end.
// ── CSV export builder ───────────────────────────────────────────────────────
// Pre-builds a single downloadable CSV in R2 from the NDJSON snapshot parts.
// Runs in the scheduled handler after the NDJSON snapshot is caught up.
// Streams the output via TransformStream → R2 put, so only one NDJSON part
// (~39MB) is in memory at a time regardless of total dataset size.
//
// The old export flow streamed ~780MB of NDJSON through the Worker, then the
// browser parsed every line, accumulated millions of rows in an array, and
// built an XLSX workbook in memory — easily 2-4GB of browser heap. This
// replaces all of that: the CSV is built once server-side, and the download
// endpoint just passes the R2 object's body straight through.

// Per-year files instead of one giant CSV — Excel and Numbers both cap out
// at 1,048,576 rows (the old .xls limit both inherited), and this dataset
// blows well past that as one file. Splitting by calendar year keeps every
// individual file comfortably under that ceiling.
const CSV_EXPORT_PREFIX = 'csv-export/';         // csv-export/2024.csv, etc.
const CSV_MANIFEST_KEY = 'csv-export/manifest.json';

const CSV_COLUMNS = [
  'transaction_date','filing_date','ticker','company_name',
  'insider_name','insider_title','transaction_type','transaction_code',
  'is_open_market','shares','price_per_share','value',
  'pct_owned_change','relationship','sector','footnotes',
];
const CSV_HEADERS = [
  'Transaction Date','Filing Date','Ticker','Company',
  'Insider Name','Insider Title','Buy/Sell','Transaction Code',
  'Open Market?','Shares','Price / Share','Value ($)',
  '% Owned Change','Relationship','Sector','Footnotes',
];

function escapeCSV(val) {
  if (val == null || val === '') return '';
  const s = String(val);
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function ndjsonRowToCSV(row) {
  return CSV_COLUMNS.map(col => {
    let v = row[col];
    if (col === 'is_open_market') v = v === true ? 'Yes' : v === false ? 'No' : '';
    return escapeCSV(v);
  }).join(',');
}

// A row's calendar year, from whichever date field is populated — same
// COALESCE(transaction_date, filing_date) precedence used everywhere else
// in this file. Since both the snapshot builder and the live delta query
// order strictly by this same expression DESCENDING, years are visited in
// a single unbroken run each (2026, then 2025, then 2024, ...) — never
// revisited once we've moved past them. That's what makes it safe to
// finalize and upload-complete one year's file the moment the next row
// belongs to an different, older year.
function rowYear(row) {
  const d = row.transaction_date || row.filing_date;
  return d ? String(d).slice(0, 4) : 'unknown';
}

const CSV_BUILD_STATE_KEY = 'filings-csv-build-state.json';
// With Workers Paid's default CPU budget, processing a whole 20,000-row
// NDJSON part in one tick is trivial — no need for a tight per-line bound.
// Set well above RAW_CHUNK_ROWS so, in practice, one tick = one whole part.
const CSV_LINES_PER_TICK = 10000;

// R2's multipart upload requires every NON-FINAL part to be the exact same
// byte length (not merely >=5MB — genuinely equal). Uploading whenever
// accumulated text happened to cross a threshold produced parts of varying
// size (8.1MB, 8.3MB, ...), which completeMultipartUpload rejects with
// "All non-trailing parts must have the same length." This version instead
// buffers bytes across ticks and slices off EXACTLY FIXED_PART_BYTES each
// time — only the true last part (any size, including the small remainder)
// is allowed to differ.
const FIXED_PART_BYTES = 5 * 1024 * 1024; // 5MB per non-final part (R2 minimum)

const CSV_BUILD_LOCK_KEY = 'filings-csv-build-lock.json';
const CSV_BUILD_LOCK_TTL_MS = 15 * 1000; // short TTL — a 1102 crash shouldn't block retries for 2 minutes

async function buildExportCSV(env) {
  if (!env.EXPORT_SNAPSHOTS) return { ok: false, error: 'R2 not configured' };

  // ── Concurrency guard ──
  // The daily cron and any manual /internal/build-csv-now burst call both
  // invoke this function — without a lock, two overlapping invocations can
  // both read "no upload exists for year X yet" before either writes state
  // back, and each independently create a multipart upload for the same
  // year (exactly what produced duplicate csv-export/2026.csv uploads).
  // A short-TTL lock makes overlap a no-op instead of a race, regardless of
  // what's calling this — cron cadence, burst loops, or both at once.
  const lockObj = await env.EXPORT_SNAPSHOTS.get(CSV_BUILD_LOCK_KEY);
  if (lockObj) {
    const lock = JSON.parse(await lockObj.text());
    if (Date.now() - lock.at < CSV_BUILD_LOCK_TTL_MS) {
      return { ok: true, idle: true, reason: 'another build tick is already in progress' };
    }
    // Stale lock (older than TTL) — a previous invocation crashed or hung
    // without clearing it. Proceed and overwrite rather than block forever.
  }
  await env.EXPORT_SNAPSHOTS.put(CSV_BUILD_LOCK_KEY, JSON.stringify({ at: Date.now() }));

  try {
    // Is there a finished NDJSON snapshot?
    const metaObj = await env.EXPORT_SNAPSHOTS.get('filings-snapshot.meta.json');
    if (!metaObj) return { ok: true, idle: true, reason: 'no snapshot yet' };
    const snapshotMeta = JSON.parse(await metaObj.text());
    if (!snapshotMeta.partCount) return { ok: true, idle: true, reason: 'empty snapshot' };

    // Is the CSV already current, and is there no build in progress?
    const stateObj = await env.EXPORT_SNAPSHOTS.get(CSV_BUILD_STATE_KEY);
    if (!stateObj) {
      const manifestObj = await env.EXPORT_SNAPSHOTS.get(CSV_MANIFEST_KEY);
      if (manifestObj) {
        const manifest = JSON.parse(await manifestObj.text());
        if (manifest.builtThrough >= snapshotMeta.builtThrough) {
          return { ok: true, idle: true, reason: 'CSV already current' };
        }
      }
    }

    const encoder = new TextEncoder();

    // ── Load or start build state ──
    let state;
    if (stateObj) {
      state = JSON.parse(await stateObj.text());
      state.nextSnapshotPartIndex = state.nextSnapshotPartIndex || 0;
      state.lineOffsetInPart = state.lineOffsetInPart || 0;
      state.totalRows = state.totalRows || 0;
      state.targetBuiltThrough = state.targetBuiltThrough || snapshotMeta.builtThrough;
      state.deltaDone = state.deltaDone || false;
      state.channels = state.channels || {}; // { [year]: { uploadId, uploadedParts, nextPartNumber, bufferB64, rows } }
    } else {
      state = {
        nextSnapshotPartIndex: 0,
        lineOffsetInPart: 0,
        totalRows: 0,
        targetBuiltThrough: snapshotMeta.builtThrough,
        deltaDone: false,
        channels: {},
      };
    }

    // ── Restore live handles for every channel touched so far ──
    // A "channel" is one calendar year's (or 'unknown''s) multipart upload.
    // Every channel EVER opened during this build stays open until the very
    // end — nothing is finalized early based on "the current row's year
    // changed." That assumption turned out to be false for this data: a row
    // can have an out-of-range transaction_date (nulled by the display
    // clamp) but a valid, different-year filing_date, so rowYear() assigns
    // it a real year that doesn't match its position in the raw-date-driven
    // traversal order — a row can legitimately show up mid-sequence
    // belonging to a year "already finished" pages ago. Keeping every
    // year's upload open the whole time makes that a complete non-issue:
    // a row just gets appended to whichever channel it belongs to,
    // whenever it shows up, in any order.
    const channels = {};
    for (const [year, saved] of Object.entries(state.channels)) {
      // Buffers are now stored as separate R2 objects, not base64 in the state.
      // Fall back to legacy bufferB64 for in-progress builds started before this change.
      let buffer;
      if (saved.bufferKey) {
        const bufObj = await env.EXPORT_SNAPSHOTS.get(saved.bufferKey);
        buffer = bufObj ? new Uint8Array(await bufObj.arrayBuffer()) : new Uint8Array(0);
      } else if (saved.bufferB64) {
        buffer = Uint8Array.from(atob(saved.bufferB64), c => c.charCodeAt(0));
      } else {
        buffer = new Uint8Array(0);
      }
      channels[year] = {
        upload: await env.EXPORT_SNAPSHOTS.resumeMultipartUpload(`${CSV_EXPORT_PREFIX}${year}.csv`, saved.uploadId),
        uploadedParts: saved.uploadedParts || [],
        nextPartNumber: saved.nextPartNumber || 1,
        buffer,
        pendingLines: [],
        rows: saved.rows || 0,
      };
    }

    function flushPendingLines(ch) {
      if (ch.pendingLines.length === 0) return;
      const chunkText = ch.pendingLines.join('\n') + '\n';
      ch.pendingLines = [];
      ch.buffer = concatBytes(ch.buffer, encoder.encode(chunkText));
    }

    async function flushFullParts(ch) {
      while (ch.buffer.length >= FIXED_PART_BYTES) {
        const slice = ch.buffer.slice(0, FIXED_PART_BYTES);
        const uploaded = await ch.upload.uploadPart(ch.nextPartNumber, slice);
        ch.uploadedParts.push({ partNumber: ch.nextPartNumber, etag: uploaded.etag });
        ch.nextPartNumber++;
        ch.buffer = ch.buffer.slice(FIXED_PART_BYTES);
      }
    }

    // Appends one row to whichever year's channel it belongs to, opening
    // that channel's multipart upload on first use. Never closes a channel
    // — that only happens once, at the very end of the whole build.
    async function appendRow(row) {
      const year = rowYear(row);
      if (!channels[year]) {
        const upload = await env.EXPORT_SNAPSHOTS.createMultipartUpload(
          `${CSV_EXPORT_PREFIX}${year}.csv`, { httpMetadata: { contentType: 'text/csv' } }
        );
        channels[year] = {
          upload,
          uploadedParts: [],
          nextPartNumber: 1,
          buffer: encoder.encode(CSV_HEADERS.map(h => escapeCSV(h)).join(',') + '\n'),
          pendingLines: [],
          rows: 0,
        };
      }
      // Exclude congressional/political trades from the paid CSV export.
      // Congressional disclosures are public record and free to view in the
      // app, but packaging them into a commercial data product crosses a line
      // we don't want to cross. Corporate Form 4 filings only.
      const txCode = row.transaction_code || '';
      if (!txCode.startsWith('CONGRESS')) {
        channels[year].pendingLines.push(ndjsonRowToCSV(row));
        channels[year].rows++;
        state.totalRows++;
      }
    }

    // Merges pending lines + slices off full parts for every channel touched
    // this tick, then serializes ALL channels back into state. A handful of
    // extra resumeMultipartUpload calls per tick (one per year seen so far,
    // capped at ~8) is trivial against the 30s CPU budget.
    async function persistAllChannels() {
      state.channels = {};
      for (const [year, ch] of Object.entries(channels)) {
        flushPendingLines(ch);
        await flushFullParts(ch);
        // Store the buffer as a separate R2 object — keeps the state JSON tiny
        const bufferKey = `csv-export/buffer-${year}.bin`;
        if (ch.buffer.length > 0) {
          await env.EXPORT_SNAPSHOTS.put(bufferKey, ch.buffer);
        }
        state.channels[year] = {
          uploadId: ch.upload.uploadId,
          uploadedParts: ch.uploadedParts,
          nextPartNumber: ch.nextPartNumber,
          bufferKey: ch.buffer.length > 0 ? bufferKey : null,
          rows: ch.rows,
        };
      }
    }

    // ── Step 0 (once, on a fresh build): the live delta is the NEWEST data
    // — has to be processed before any snapshot part so state.channels
    // reflects it too, though order no longer matters for correctness now
    // that channels never close early — this is just about keeping the
    // the live delta out of the (larger, slower) snapshot-part loop. ──
    if (!state.deltaDone) {
      const today = new Date().toISOString().split('T')[0];
      try {
        const deltaResult = await neonFetch(env, `
          SELECT ${exportSelectCols(today)}
          FROM public.filings
          WHERE COALESCE(transaction_date,filing_date)::date > '${state.targetBuiltThrough}'::date
          ORDER BY COALESCE(transaction_date,filing_date) DESC
        `);
        for (const row of (deltaResult.rows || [])) {
          await appendRow(row);
        }
      } catch (e) {
        console.error('[Worker] CSV build: delta query failed (non-fatal):', e.message);
        // Snapshot data alone is still valuable — degrade to slightly stale
      }
      state.deltaDone = true;
      await persistAllChannels();
      await env.EXPORT_SNAPSHOTS.put(CSV_BUILD_STATE_KEY, JSON.stringify(state));
      return { ok: true, done: false, phase: 'delta', totalRows: state.totalRows };
    }

    // ── Process a bounded number of lines from the current snapshot part ──
    if (state.nextSnapshotPartIndex < snapshotMeta.partCount) {
      const i = state.nextSnapshotPartIndex;
      const partKey = `filings-snapshot-parts/${String(i).padStart(6, '0')}.ndjson`;
      const partObj = await env.EXPORT_SNAPSHOTS.get(partKey);

      let lines = [];
      if (partObj) {
        const text = await partObj.text();
        if (text && text.length >= 10) lines = text.split('\n');
        else console.warn(`[Worker] CSV build: empty/corrupt ${partKey} (${text?.length || 0} bytes), skipping`);
      } else {
        console.warn(`[Worker] CSV build: missing ${partKey}`);
      }

      const startAt = state.lineOffsetInPart;
      const endAt = Math.min(startAt + CSV_LINES_PER_TICK, lines.length);
      for (let li = startAt; li < endAt; li++) {
        const line = lines[li];
        if (!line || !line.trim()) continue;
        try {
          await appendRow(JSON.parse(line));
        } catch { /* skip corrupt line */ }
      }

      if (endAt >= lines.length) {
        state.nextSnapshotPartIndex++;
        state.lineOffsetInPart = 0;
      } else {
        state.lineOffsetInPart = endAt;
      }

      await persistAllChannels();
      await env.EXPORT_SNAPSHOTS.put(CSV_BUILD_STATE_KEY, JSON.stringify(state));
      return {
        ok: true, done: false,
        partsProcessed: state.nextSnapshotPartIndex,
        totalParts: snapshotMeta.partCount,
        lineOffsetInCurrentPart: state.lineOffsetInPart,
        totalRows: state.totalRows,
      };
    }

    // ── All rows processed — finalize every channel, exactly once each ──
    const finishedYears = [];
    for (const [year, ch] of Object.entries(channels)) {
      flushPendingLines(ch);
      await flushFullParts(ch);
      if (ch.buffer.length > 0) {
        const uploaded = await ch.upload.uploadPart(ch.nextPartNumber, ch.buffer);
        ch.uploadedParts.push({ partNumber: ch.nextPartNumber, etag: uploaded.etag });
      }
      await ch.upload.complete(ch.uploadedParts);
      if (year !== 'unknown') finishedYears.push({ year, totalRows: ch.rows });
    }
    const undatedRows = channels['unknown'] ? channels['unknown'].rows : 0;

    await env.EXPORT_SNAPSHOTS.put(CSV_MANIFEST_KEY, JSON.stringify({
      builtThrough: state.targetBuiltThrough,
      totalRows: state.totalRows,
      years: finishedYears.sort((a, b) => Number(a.year) - Number(b.year)),
      // Rows with no usable date — not part of `years`, so the download
      // endpoint's cutoff-year filtering never touches this file. It has no
      // date to be "before or after" a purchase, so it's included in every
      // download unconditionally, same as any fully-past year would be.
      undatedRows,
      updatedAt: new Date().toISOString(),
    }));
    await env.EXPORT_SNAPSHOTS.delete(CSV_BUILD_STATE_KEY).catch(()=>{});
    // Clean up externalized buffer files
    for (const year of Object.keys(channels)) {
      await env.EXPORT_SNAPSHOTS.delete(`csv-export/buffer-${year}.bin`).catch(()=>{});
    }

    // ── Build a pre-built ZIP from the year CSVs ─────────────────────────
    // This runs once daily with no time pressure (cron, not a user request).
    // The download handlers just serve this single file directly from R2 —
    // no on-the-fly ZIP building, no CRC computation, no memory pressure.
    console.log('[Worker] Building pre-built ZIP from year CSVs...');
    try {
      const allYears = finishedYears.sort((a, b) => Number(a.year) - Number(b.year));
      const zipEntries = [];
      for (const y of allYears) {
        zipEntries.push({
          name: `seli_insider_trades_${y.year}.csv`,
          r2Key: `${CSV_EXPORT_PREFIX}${y.year}.csv`,
          env,
        });
      }
      if (undatedRows > 0) {
        zipEntries.push({
          name: 'seli_insider_trades_undated.csv',
          r2Key: `${CSV_EXPORT_PREFIX}unknown.csv`,
          env,
        });
      }
      await buildZipToR2(env, 'csv-export/full-export.zip', zipEntries);
      console.log('[Worker] Pre-built ZIP uploaded to csv-export/full-export.zip');
    } catch (e) {
      console.error('[Worker] Pre-built ZIP failed (non-fatal — downloads will retry):', e.message);
    }

    console.log(`[Worker] CSV export built: ${state.totalRows.toLocaleString()} rows across ${finishedYears.length} years (+ ${undatedRows} undated), through ${state.targetBuiltThrough}`);
    return { ok: true, done: true, totalRows: state.totalRows, years: finishedYears.length, undatedRows };
  } catch (e) {
    // State is only persisted after each step fully succeeds, so if this
    // throws mid-tick, the next tick just re-reads the last-saved state and
    // retries the same step — no partial/corrupt data, no cleanup needed
    // here. Any in-progress multipart upload stays open on R2's side until
    // completed or explicitly aborted, so nothing to abort on a transient
    // failure we intend to retry.
    console.error('[Worker] CSV build failed:', e.message, e.stack?.slice(0, 500));
    return { ok: false, error: e.message };
  } finally {
    await env.EXPORT_SNAPSHOTS.delete(CSV_BUILD_LOCK_KEY).catch(()=>{});
  }
}


// ── GitHub workflow scheduler ───────────────────────────────────────────────
// GitHub's own cron delayed on-the-hour runs by hours or dropped them, so the
// 4-minute tick starts the workflows instead. The tick lands in each half
// hour's first four minutes exactly once (minutes 0-3 and 30-33), so each slot
// fires one run. All times UTC.
//   ingest.yml (tier input)
//     08:00 every day        wide  (4 days back, prices, Congress)
//     12:00 weekdays         pre   (2 days back, prices, tweet cards)
//     13:30-20:30 weekdays   poll  (hourly at :30, instant alerts; hourly keeps
//                            GitHub Actions inside the free 2,000 min/month)
//     21:00 weekdays         post  (1 day back, prices, tweet cards)
//   emails.yml (job input)
//     12:30 weekdays         daily    Pro daily digest, after the pre-market ingest
//     13:00 every day        welcome
//     22:00 Sunday           weekly
// Needs GH_DISPATCH_TOKEN (secret; fine-grained, this repo only, Actions:
// read & write) and GH_REPO (var, "owner/repo").
function slotOf(now) {
  const m = now.getUTCMinutes();
  if (m % 30 >= 4) return null;
  return { slot: now.getUTCHours() * 60 + (m < 30 ? 0 : 30), dow: now.getUTCDay() };
}

export function ingestTierFor(now) {
  const s = slotOf(now);
  if (!s) return null;
  const weekday = s.dow >= 1 && s.dow <= 5;
  if (s.slot === 8 * 60) return 'wide';
  if (!weekday) return null;
  if (s.slot === 12 * 60) return 'pre';
  if (s.slot === 21 * 60) return 'post';
  if (s.slot >= 13 * 60 + 30 && s.slot <= 20 * 60 + 30 && s.slot % 60 === 30) return 'poll';
  return null;
}

export function emailJobFor(now) {
  const s = slotOf(now);
  if (!s) return null;
  const weekday = s.dow >= 1 && s.dow <= 5;
  if (weekday && s.slot === 12 * 60 + 30) return 'daily';
  if (s.slot === 13 * 60) return 'welcome';
  if (s.dow === 0 && s.slot === 22 * 60) return 'weekly';
  return null;
}

async function dispatchWorkflow(env, file, inputs) {
  const res = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/${file}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'seli-worker',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ref: env.GH_REF || 'main', inputs }),
  });
  if (res.status !== 204) {
    // 401 bad/expired token, 403 token lacks Actions write, 404 wrong repo,
    // 422 the workflow on main doesn't have that input yet.
    throw new Error(`${file}: GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}

async function dispatchScheduled(env, now) {
  const tier = ingestTierFor(now);
  const job = emailJobFor(now);
  if (!tier && !job) return null;
  if (!env.GH_DISPATCH_TOKEN || !env.GH_REPO) {
    console.warn('[Dispatch] GH_DISPATCH_TOKEN / GH_REPO not set; GitHub backup schedules only');
    return null;
  }
  const started = [];
  const errors = [];
  if (tier) await dispatchWorkflow(env, 'ingest.yml', { tier }).then(() => started.push(`ingest:${tier}`), e => errors.push(e.message));
  if (job) await dispatchWorkflow(env, 'emails.yml', { job }).then(() => started.push(`emails:${job}`), e => errors.push(e.message));
  if (errors.length) throw new Error(errors.join(' | '));
  return started.join(', ');
}

// ── Dead-man's-switch: ingestion health check ───────────────────────────────
// Runs inside the scheduled handler. Checks if the most recent filing in the
// database is older than 48 hours AND it's a weekday (no filings expected on
// weekends). If so, sends a one-time alert email to ADMIN_EMAIL via Resend.
// Uses R2 to track when the last alert was sent to avoid spamming every tick.
//
// Setup: add ADMIN_EMAIL as a Worker secret (wrangler secret put ADMIN_EMAIL)
async function checkIngestionHealth(env, now = new Date()) {
  if (!env.RESEND_API_KEY) return;
  const adminEmail = env.ADMIN_EMAIL || 'admin@seli.app';

  // Runs from the */4 cron once a day at 2pm ET on weekdays (see scheduled()).
  // It used to run from the 6am UTC cron and return early before 9am ET,
  // which is always true at 6am UTC, so it never ran. It also checked every
  // row, so the daily House import kept it looking healthy while the Form 4
  // ingest could be dead.
  const et = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const dow = et.getDay();
  if (dow === 0 || dow === 6) return;
  const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = ymd(et);
  const prev = new Date(et); prev.setDate(prev.getDate() - (dow === 1 ? 3 : 1));
  const prevBizDay = ymd(prev);
  const daysAgo = n => { const d = new Date(et); d.setDate(d.getDate() - n); return ymd(d); };

  const r = await neonFetch(env, `
    SELECT MAX(filing_date) FILTER (WHERE COALESCE(transaction_code, '') NOT LIKE 'CONGRESS%')           AS form4,
           MAX(filing_date) FILTER (WHERE transaction_code LIKE 'CONGRESS%' AND insider_title = 'House')  AS house,
           MAX(filing_date) FILTER (WHERE transaction_code LIKE 'CONGRESS%' AND insider_title = 'Senate') AS senate
      FROM public.filings
     WHERE filing_date >= CURRENT_DATE - 120`);
  const row = r?.rows?.[0] || {};
  const day = v => (v ? String(v).slice(0, 10) : null);
  const form4 = day(row.form4), house = day(row.house), senate = day(row.senate);

  const problems = [];
  // Hundreds of Form 4s land every business day. Nothing today by 2pm AND
  // nothing on the previous business day means the ingest is down. Requiring
  // both keeps market holidays from setting it off.
  if (!form4 || form4 < prevBizDay) {
    problems.push({ key: `form4:${form4}`, text: `<strong>Form 4 ingest:</strong> newest insider filing is from ${form4 || 'more than 120 days ago'}. Check the ingest workflow runs on GitHub and the Worker dispatch log.` });
  }
  if (!house || house < daysAgo(10)) {
    problems.push({ key: `house:${house}`, text: `<strong>House import:</strong> newest House trade was filed ${house || 'more than 120 days ago'}. The daily political trades run may be failing.` });
  }
  if (!senate || senate < daysAgo(30)) {
    problems.push({ key: `senate:${senate}`, text: `<strong>Senate import:</strong> newest Senate trade was filed ${senate || 'more than 120 days ago'}. This one runs from your Mac: <code>python fetch_political_trades.py --senate --days 60</code>` });
  }
  if (!problems.length) return;

  // Email once per gap, not every day the gap continues.
  const signature = problems.map(p => p.key).join('|');
  const MARKER = '_internal/last-ingestion-alert.txt';
  if (env.EXPORT_SNAPSHOTS) {
    try {
      const marker = await env.EXPORT_SNAPSHOTS.get(MARKER);
      if (marker && (await marker.text()) === signature) return;
    } catch {}
  }

  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.ALERTS_FROM_EMAIL || 'alerts@mail.seli.app',
      to: adminEmail,
      subject: `Seli data check: ${problems.length} feed${problems.length > 1 ? 's' : ''} behind`,
      html: `<p>Checked ${today} at 2pm ET.</p><ul>${problems.map(p => `<li>${p.text}</li>`).join('')}</ul>
             <p>You'll get this again only if the situation changes.</p>`,
    }),
  });
  if (!resp.ok) throw new Error(`Resend ${resp.status}`);

  if (env.EXPORT_SNAPSHOTS) {
    try { await env.EXPORT_SNAPSHOTS.put(MARKER, signature); } catch {}
  }
  console.log(`[IngestionHealth] Alert sent: ${signature}`);
}

// Same idea for fetch_political_trades.py. The check above can't catch a
// broken Congress import, because Form 4s keep the overall newest date fresh.
// Members file every few days, so 10 days with nothing new means the scraper
// is broken (the Senate/House sites change their pages now and then).
async function checkCongressHealth(env) {
  if (!env.RESEND_API_KEY) return;
  const result = await neonFetch(env,
    `SELECT MAX(filing_date) AS last FROM public.filings
      WHERE transaction_code LIKE 'CONGRESS%' AND filing_date <= CURRENT_DATE`);
  const raw = result?.rows?.[0]?.last;
  if (!raw) return;
  const last = String(raw).slice(0, 10);
  const days = Math.floor((Date.now() - new Date(last + 'T12:00:00').getTime()) / 864e5);
  if (days < 10) return;

  const KEY = '_internal/last-congress-alert.txt';
  if (env.EXPORT_SNAPSHOTS) {
    try {
      const marker = await env.EXPORT_SNAPSHOTS.get(KEY);
      if (marker && (await marker.text()) === last) return; // already alerted for this gap
    } catch {}
  }
  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.ALERTS_FROM_EMAIL || 'alerts@mail.seli.app',
      to: env.ADMIN_EMAIL || 'admin@seli.app',
      subject: `Seli Congress import gap: nothing new in ${days} days`,
      html: `<p>The newest Congress disclosure in the database was filed <strong>${last}</strong> (${days} days ago).</p>
             <p>Run <code>python fetch_political_trades.py --days 30 --dry-run</code> and check the log. The usual causes are the
             Senate search changing its login/CSRF flow or the House index URL moving.</p>
             <p>This alert won't repeat until new disclosures come in and a new gap starts.</p>`,
    }),
  });
  if (env.EXPORT_SNAPSHOTS) {
    try { await env.EXPORT_SNAPSHOTS.put(KEY, last); } catch {}
  }
  console.log(`[CongressHealth] Alert sent — last ${last}, ${days} days ago`);
}

// ── Guest CSV Checkout — no auth required ────────────────────────────────
// Creates a Stripe Checkout Session for the $39.99 data export. Stripe
// collects the email and payment. On success, redirects to the app's
// /purchase-complete page with the session_id.
// True when a guest order's charge was refunded (fully or partly) or disputed.
async function guestOrderRevoked(stripe, paymentIntentId) {
  if (!paymentIntentId || String(paymentIntentId).startsWith('cs_')) return false; // $0 promo orders have no charge
  try {
    const charges = await stripe.charges.list({ payment_intent: paymentIntentId, limit: 1 });
    const c = charges.data[0];
    return !!(c && (c.refunded || c.amount_refunded > 0 || c.disputed));
  } catch (e) {
    console.error('[Guest CSV] refund check failed, allowing:', e.message);
    return false;
  }
}

async function handleGuestCSVCheckout(request, env, origin) {
  try {
    const Stripe = (await import("stripe")).default;
    const stripe = new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient(),
    timeout: 20000, apiVersion: "2024-06-20" }); // fail fast instead of hanging (Stripe's default is 80s)
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      allow_promotion_codes: true,
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: {
            name: 'Seli Insider Trading Dataset (CSV Export)',
            description: 'Complete SEC Form 4 insider trading dataset. 10+ years of corporate insider filings, 18 fields per transaction, one CSV per year. One-time purchase.',
          },
          unit_amount: 3999,
        },
        quantity: 1,
      }],
      customer_creation: 'if_required',
      success_url: `${env.APP_URL || 'https://seli.app'}/purchase-complete?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${env.APP_URL || 'https://seli.app'}/data-download`,
      metadata: { type: 'csv_export_guest' },
    });
    return corsResponse({ url: session.url }, 200, origin, env);
  } catch (e) {
    console.error('[Guest CSV Checkout]', e.message);
    return corsResponse({ error: 'Failed to create checkout session' }, 500, origin, env);
  }
}

// ── Guest CSV Download — verifies purchase, serves ZIP ───────────────────
// Accepts either { session_id } (from checkout redirect) or
// { order_id, email } (for re-downloads). Verifies against Stripe,
// then streams the ZIP from R2.
async function handleGuestCSVDownload(request, env, origin, ctx) {
  try {
    const body = await request.json();
    const Stripe = (await import("stripe")).default;
    const stripe = new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient(),
    timeout: 20000, apiVersion: "2024-06-20" }); // fail fast instead of hanging (Stripe's default is 80s)
    let paymentIntent;
    let customerEmail;
    let purchaseDate;

    if (body.session_id) {
      // Fresh checkout — verify the session is paid
      const session = await stripe.checkout.sessions.retrieve(body.session_id);
      if (session.payment_status !== 'paid') {
        return corsResponse({ error: 'Payment not completed' }, 402, origin, env);
      }
      // When a 100% promo code makes the total $0, Stripe skips creating a
      // PaymentIntent entirely — session.payment_intent is null. Fall back
      // to the session ID as the order identifier in that case.
      paymentIntent = session.payment_intent || body.session_id;
      customerEmail = session.customer_details?.email;
      purchaseDate = new Date(session.created * 1000).toISOString().split('T')[0];

      // Info-only mode: just return order details without streaming the ZIP
      if (body.info_only) {
        // Send confirmation email on first info_only call (i.e. when the user
        // first lands on /purchase-complete). Idempotent: Stripe session ID
        // is unique, so even if called twice the email is the same content.
        // Once per order: this runs on every visit to /purchase-complete, and
        // anyone holding the link could otherwise trigger repeat emails.
        const emailedKey = `csv-export/emailed/${body.session_id}`;
        const alreadyEmailed = await env.EXPORT_SNAPSHOTS.head(emailedKey).catch(() => null);
        if (customerEmail && env.RESEND_API_KEY && !alreadyEmailed && !(await guestOrderRevoked(stripe, session.payment_intent))) {
          ctx?.waitUntil?.(env.EXPORT_SNAPSHOTS.put(emailedKey, new Date().toISOString()).catch(() => {}));
          const m = dataExportEmail({ orderId: paymentIntent, email: customerEmail, through: purchaseDate,
            downloadUrl: `https://seli.app/purchase-complete?session_id=${encodeURIComponent(body.session_id)}`,
            address: env.MAILING_ADDRESS || '' });
          ctx?.waitUntil?.(sendEmail(env, { to: customerEmail, subject: m.subject, html: m.html, tag: 'data_export' })
            .catch(e => console.error('[Guest CSV] confirmation email failed:', e.message)));
        }
        return corsResponse({
          order_id: paymentIntent,
          email: customerEmail,
          purchase_date: purchaseDate,
        }, 200, origin, env);
      }
    } else if (body.order_id && body.email) {
      // Re-download — verify order_id is a real paid PaymentIntent,
      // or a Checkout Session (for $0 promo-code orders where no
      // PaymentIntent was created).
      try {
        if (body.order_id.startsWith('cs_')) {
          // $0 order — order_id is a Checkout Session ID
          const session = await stripe.checkout.sessions.retrieve(body.order_id);
          if (session.payment_status !== 'paid') {
            return corsResponse({ error: 'Payment not found or not completed' }, 404, origin, env);
          }
          const sessEmail = session.customer_details?.email;
          if (!sessEmail || sessEmail.toLowerCase() !== body.email.toLowerCase()) {
            return corsResponse({ error: 'Email does not match this order' }, 403, origin, env);
          }
          paymentIntent = body.order_id;
          customerEmail = sessEmail;
          purchaseDate = new Date(session.created * 1000).toISOString().split('T')[0];
        } else {
          // Normal order — order_id is a PaymentIntent ID
          const pi = await stripe.paymentIntents.retrieve(body.order_id);
          if (pi.status !== 'succeeded') {
            return corsResponse({ error: 'Payment not found or not completed' }, 404, origin, env);
          }
          const charges = await stripe.charges.list({ payment_intent: body.order_id, limit: 1 });
          const chargeEmail = charges.data[0]?.billing_details?.email || charges.data[0]?.receipt_email;
          if (!chargeEmail || chargeEmail.toLowerCase() !== body.email.toLowerCase()) {
            return corsResponse({ error: 'Email does not match this order' }, 403, origin, env);
          }
          paymentIntent = body.order_id;
          customerEmail = chargeEmail;
          purchaseDate = new Date(pi.created * 1000).toISOString().split('T')[0];
        }
      } catch (e) {
        return corsResponse({ error: 'Order not found' }, 404, origin, env);
      }
    } else {
      return corsResponse({ error: 'Missing session_id or order_id+email' }, 400, origin, env);
    }

    // Refunded or disputed orders lose download access, same as signed-in
    // purchases (the webhook only revokes those; guest orders live in Stripe).
    if (await guestOrderRevoked(stripe, paymentIntent)) {
      return corsResponse({ error: 'This order was refunded or disputed, so the download is no longer available.' }, 403, origin, env);
    }
    // Re-downloads serve the copy frozen at the first download, as the
    // receipt promises. (This used to re-copy the latest ZIP over the frozen
    // one on every download, so buyers got fresh data forever.)
    const frozenKey = paymentIntent ? `csv-export/purchases/${paymentIntent}.zip` : null;
    let zipObj = frozenKey ? await env.EXPORT_SNAPSHOTS.get(frozenKey) : null;
    const firstDownload = !zipObj;
    if (!zipObj) zipObj = await env.EXPORT_SNAPSHOTS.get('csv-export/full-export.zip');
    if (!zipObj) {
      return corsResponse({ error: 'Export is being prepared — try again in a few minutes.' }, 503, origin, env);
    }
    if (firstDownload && paymentIntent && ctx) {
      ctx.waitUntil(
        copyR2Object(env, 'csv-export/full-export.zip', `csv-export/purchases/${paymentIntent}.zip`)
          .then(ok => ok && console.log(`[Guest CSV] Frozen snapshot for ${paymentIntent}`))
          .catch(e => console.error(`[Guest CSV] Snapshot copy failed: ${e.message}`))
      );
    }

    return new Response(zipObj.body, {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="seli_insider_trades.zip"`,
        'Content-Length': String(zipObj.size),
        ...corsHeaders(origin, env),
      },
    });
  } catch (e) {
    console.error('[Guest CSV Download]', e.message);
    return corsResponse({ error: 'Download failed' }, 500, origin, env);
  }
}

// ── CSV download endpoint ────────────────────────────────────────────────────
// Auth check + purchase gate, then bundle the per-year CSVs into a ZIP,
// scoped to the DATE THE PURCHASE WAS MADE — not today. A re-download a
// week later must not silently hand over a week of extra data the person
// never paid for; it should show exactly what existed at purchase time,
// same as the day they bought it.
async function handleCSVDownload(request, env, origin, ctx) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  let body = {};
  try { body = JSON.parse(await request.text()); } catch {}
  const mode = body.mode === 'redownload' ? 'redownload' : 'consume';

  // ── Purchase gate — now also fetches purchased_at, since that's the
  // cutoff the export gets scoped to, not "today" ──
  let purchaseKey;
  let purchasedAt;
  try {
    if (mode === 'consume') {
      const result = await neonFetch(env,
        `SELECT stripe_payment_intent_id, purchased_at FROM public.data_purchases
         WHERE clerk_user_id = ${sqlVal(clerkUserId)} AND downloaded_at IS NULL
         ORDER BY purchased_at DESC LIMIT 1`
      );
      purchaseKey = result.rows?.[0]?.stripe_payment_intent_id;
      purchasedAt = result.rows?.[0]?.purchased_at;
      if (!purchaseKey) {
        return corsResponse({
          error: "You've already used this purchase's one-time download — buy again for a fresh export, or use Re-download in Settings > Billing."
        }, 403, origin, env);
      }
    } else {
      // Re-download reflects the cutoff of the SPECIFIC purchase being
      // re-downloaded — passed from the UI as purchaseId — not just
      // whichever purchase happens to be most recent overall. Without this,
      // clicking "Re-download" next to an OLDER purchase in the history
      // list would silently use a NEWER purchase's cutoff instead (if one
      // existed), handing over data the person never paid for on that
      // older purchase. Falls back to most-recent only if no id is given,
      // for compatibility with any caller that predates this.
      const purchaseId = typeof body.purchaseId === 'string' ? body.purchaseId : null;
      const result = await neonFetch(env,
        purchaseId
          ? `SELECT purchased_at FROM public.data_purchases
             WHERE clerk_user_id = ${sqlVal(clerkUserId)}
               AND stripe_payment_intent_id = ${sqlVal(purchaseId)}
             LIMIT 1`
          : `SELECT purchased_at FROM public.data_purchases
             WHERE clerk_user_id = ${sqlVal(clerkUserId)}
             ORDER BY purchased_at DESC LIMIT 1`
      );
      purchasedAt = result.rows?.[0]?.purchased_at;
      if (!purchasedAt) {
        return corsResponse({ error: 'Full data export requires a one-time purchase.' }, 403, origin, env);
      }
    }
  } catch (e) {
    console.error('[Worker] CSV download purchase check failed:', e.message);
    return corsResponse({ error: 'Could not verify export access — try again in a moment.' }, 500, origin, env);
  }

  // Mark purchase consumed before serving
  if (mode === 'consume' && purchaseKey) {
    await neonFetch(env,
      `UPDATE public.data_purchases SET downloaded_at = now()
       WHERE stripe_payment_intent_id = ${sqlVal(purchaseKey)}`
    ).catch(e => console.error('[Worker] Failed to mark export consumed:', e.message));
  }

  // Check for a frozen purchase snapshot first — this contains the data
  // as it was when the customer bought. If no snapshot exists (purchases
  // made before this feature was added), serve the full current ZIP and
  // create the snapshot in the background for next time.
  const snapshotKey = purchaseKey ? `csv-export/purchases/${purchaseKey}.zip` : null;
  let zipObj = null;

  if (snapshotKey) {
    zipObj = await env.EXPORT_SNAPSHOTS.get(snapshotKey);
  }

  if (!zipObj) {
    // No frozen snapshot — serve current full ZIP
    zipObj = await env.EXPORT_SNAPSHOTS.get('csv-export/full-export.zip');

    // Create the snapshot for next time (background, non-blocking)
    if (zipObj && snapshotKey && ctx) {
      ctx.waitUntil(
        copyR2Object(env, 'csv-export/full-export.zip', snapshotKey)
          .then(ok => ok && console.log(`[CSV Download] Created snapshot for ${purchaseKey}`))
          .catch(e => console.error(`[CSV Download] Snapshot copy failed: ${e.message}`))
      );
    }
  }

  if (!zipObj) {
    return corsResponse({ error: 'Export is being prepared — try again in a few minutes.' }, 202, origin, env);
  }

  return new Response(zipObj.body, {
    status: 200,
    headers: {
      ...corsHeaders(origin, env),
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="seli_insider_trades.zip"`,
      'Content-Length': String(zipObj.size),
    },
  });
}




export default Sentry.withSentry(
  (env) => ({
    dsn: env.SENTRY_DSN,
    tracesSampleRate: 0.1, // 10% of requests get full performance tracing — errors are always captured regardless of this number, this only controls trace volume/cost
  }),
  workerHandler
);
async function handleQuery(request, env, origin) {
  // Parse body — handle both GET (no body) and POST
  let query = '';
  if (request.method === 'POST') {
    let bodyText = '';
    try { bodyText = await request.text(); } catch (e) {
      return corsResponse({ error: 'Failed to read request' }, 400, origin, env);
    }

    if (!bodyText || bodyText.trim() === '') {
      return corsResponse({ error: 'Empty request body' }, 400, origin, env);
    }

    let body;
    try { body = JSON.parse(bodyText); }
    catch (e) {
      return corsResponse({ error: 'Invalid request format' }, 400, origin, env);
    }

    query = body.query || '';
  }

  if (!query || typeof query !== 'string') {
    return corsResponse({ error: 'Missing query' }, 400, origin, env);
  }

  // ── SQL safety ─────────────────────────────────────────────────────────
  // The client builds SQL strings and sends them here. This is a generic
  // passthrough, so it MUST be locked down hard:
  //
  //   1. Must start with SELECT (no INSERT/UPDATE/DELETE/DROP/etc.)
  //   2. No semicolons — prevents multi-statement injection
  //   3. Only allowed tables — prevents reading subscriptions, data_purchases, etc.
  //   4. No dangerous keywords anywhere in the query
  //
  // Long-term: replace this passthrough with named endpoints entirely.
  // This is the pragmatic hardening for the existing architecture.

  // Strip SQL comments BEFORE normalizing whitespace. Order matters:
  // -- comments end at \n, but the whitespace normalizer below converts
  // all newlines to spaces first. If we normalize first, the comment
  // regex can't find where the comment ends and eats the rest of the
  // query. The leaderboard query has "-- splitting into multiple rows"
  // which caused INTO (a blocked keyword) to fire on every request.
  const decommented = query
    .replace(/--[^\n]*/g, '')           // strip single-line comments
    .replace(/\/\*[\s\S]*?\*\//g, '');  // strip block comments

  const normalized = decommented.replace(/\s+/g, ' ').trim();
  const upper = normalized.toUpperCase();

  // Must start with SELECT
  if (!upper.startsWith('SELECT')) {
    return corsResponse({ error: 'Only SELECT queries allowed' }, 403, origin, env);
  }

  // Block semicolons — prevents "SELECT 1; DROP TABLE filings; --"
  if (normalized.includes(';')) {
    console.error('[Worker] Query rejected: contains semicolon');
    return corsResponse({ error: 'Query rejected' }, 403, origin, env);
  }

  // Block dangerous SQL keywords that have no place in a read-only query.
  // Checked against the normalized uppercase version. Word-boundary checks
  // (\b) prevent false positives on column names like "updated_at".
  const BLOCKED_KEYWORDS = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|EXECUTE|EXEC|COPY|LOAD|IMPORT|INTO)\b/;
  if (BLOCKED_KEYWORDS.test(upper)) {
    console.error('[Worker] Query rejected: contains blocked keyword');
    return corsResponse({ error: 'Query rejected' }, 403, origin, env);
  }

  // Table allowlist — only the two tables the client legitimately queries.
  // Any reference to another table (subscriptions, data_purchases,
  // cancellation_feedback, etc.) is either a mistake or an attack.
  // The allowlist below only sees schema-qualified names, and Postgres
  // resolves a bare "FROM user_preferences" through search_path to
  // public.user_preferences. So "SELECT email FROM user_preferences" used to
  // pass every check here. Block private tables and system catalogs by bare
  // name too, anywhere in the query.
  const PRIVATE_NAMES = /\b(user_preferences|user_watchlist|user_feedback|subscriptions|data_purchases|cancellation_feedback|snaptrade_\w+|pg_\w+|information_schema|dblink\w*|lo_\w+|current_setting|set_config|query_to_xml\w*|table_to_xml\w*|xpath)\b/i;
  if (PRIVATE_NAMES.test(normalized)) {
    console.error('[Worker] Query rejected: references a private table or system object');
    return corsResponse({ error: 'Query rejected' }, 403, origin, env);
  }
  const ALLOWED_TABLES = ['public.filings', 'public.prices_history', 'public.benchmark_prices'];
  const tableRefs = normalized.match(/public\.\w+/gi) || [];
  for (const ref of tableRefs) {
    if (!ALLOWED_TABLES.includes(ref.toLowerCase())) {
      console.error(`[Worker] Query rejected: disallowed table ${ref}`);
      return corsResponse({ error: 'Query rejected' }, 403, origin, env);
    }
  }

  // ── Free-tier date floor enforcement ────────────────────────────────────
  // This can't live in edgar.js alone — the client builds the SQL string
  // itself and sends it here, so a free user could just edit the request in
  // dev tools and delete the date filter. This clamps it server-side instead:
  // if the caller isn't Pro, any date-floor literal this query contains gets
  // rewritten to no earlier than 1 year ago, regardless of what was sent.
  if (query.toLowerCase().includes('public.filings')) {
    const clerkUserId = await verifiedUserId(request, env);
    let isPro = false;
    if (clerkUserId) {
      try {
        const result = await neonFetch(env,
          `SELECT plan FROM public.subscriptions WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
        );
        isPro = result.rows?.[0]?.plan === 'pro';
      } catch (e) {
        console.error('[Worker] Plan check failed, defaulting to free-tier restrictions:', e.message);
      }
    }

    if (!isPro) {
      const freeFloor = new Date();
      freeFloor.setDate(freeFloor.getDate() - 365);
      const floorStr = freeFloor.toISOString().slice(0, 10);

      // Find any `>= 'YYYY-MM-DD'` date-floor literal in the query and clamp
      // it to no earlier than the free floor — never let the client's date
      // reach further back than this, whatever they sent.
      query = query.replace(/>=\s*'(\d{4}-\d{2}-\d{2})'/g, (match, dateStr) => {
        return dateStr < floorStr ? `>= '${floorStr}'` : match;
      });

      // Also catch `CURRENT_DATE - INTERVAL 'N years/months/days'` expressions.
      // The leaderboard query uses this syntax instead of literal dates, so the
      // regex above misses it. Clamp any interval older than 1 year to 1 year.
      query = query.replace(
        /CURRENT_DATE\s*-\s*INTERVAL\s*'(\d+)\s*(year|month|day|week)s?'/gi,
        (match, amount, unit) => {
          const n = parseInt(amount, 10);
          const unitLower = unit.toLowerCase();
          // Convert everything to approximate days for comparison
          const days = unitLower === 'year' ? n * 365
            : unitLower === 'month' ? n * 30
            : unitLower === 'week' ? n * 7
            : n; // day
          if (days > 365) {
            return `CURRENT_DATE - INTERVAL '365 days'`;
          }
          return match;
        }
      );
    }
  }

  // Parse connection string to get host, role, database
  const connStr = env.NEON_CONNECTION_STRING;
  if (!connStr) {
    return corsResponse({ error: 'NEON_CONNECTION_STRING not configured' }, 500, origin, env);
  }

  let host, role, database;
  try {
    const u = new URL(connStr);
    host     = u.hostname;                      // ep-xxx.us-east-1.aws.neon.tech
    role     = u.username;                      // neondb_owner
    database = u.pathname.replace(/^\//, '');   // neondb
  } catch {
    return corsResponse({ error: 'Invalid NEON_CONNECTION_STRING' }, 500, origin, env);
  }

  // Use full connection string including password in the header
  const headers = {
    'Content-Type':           'application/json',
    'Neon-Connection-String': connStr,  // full postgresql://role:password@host/db
  };

  let resp;
  try {
    resp = await fetch(`https://${host}/sql`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query }),
    });
  } catch (e) {
    console.error('[Worker] Neon fetch failed:', e.message);
    return corsResponse({ error: 'Database temporarily unavailable' }, 502, origin, env);
  }

  const text = await resp.text();
  let result;
  try { result = JSON.parse(text); }
  catch {
    console.error('[Worker] Invalid Neon response:', text.slice(0,200));
    return corsResponse({ error: 'Database returned an unexpected response' }, 502, origin, env);
  }

  // Leaderboard queries are heavy aggregations that only change when new
  // filings are ingested (~daily). Cache them at the edge for 30 minutes
  // so concurrent users hitting the same leaderboard don't each trigger a
  // fresh Neon aggregation.
  const isLeaderboard = query.toLowerCase().includes('benchmark_prices');
  const extraHeaders = isLeaderboard ? { 'Cache-Control': 'public, max-age=1800' } : {};

  return new Response(
    JSON.stringify(result),
    { status: resp.status, headers: { ...corsHeaders(origin, env), 'Content-Type': 'application/json', ...extraHeaders } }
  );
}

// ── Full data export — the real access-control gate ─────────────────────────
// Two modes, both requiring a real purchase record, checked server-side:
//
//   mode: 'consume' (default) — used by the Data page's own Export CSV
//   button. Requires a purchase that hasn't been downloaded yet
//   (downloaded_at IS NULL). Marks it consumed on success. This is what
//   makes the purchase genuinely one-time — previously ANY purchase, ever,
//   permanently unlocked unlimited fresh exports for free, which is not
//   what "one-time" is supposed to mean.
//
//   mode: 'redownload' — used by the Settings > Billing "Re-download"
//   button. Requires only that a purchase exists at all (any, used or
//   not) — a deliberate, narrow exception for "I lost the file, get it
//   again," not a second general-purpose export button. Never marks
//   anything as consumed.
//
// Needs a new column: ALTER TABLE public.data_purchases ADD COLUMN
// downloaded_at timestamptz NULL;
// ── Full data export — the real access-control gate ─────────────────────────
// Two modes, both requiring a real purchase record, checked server-side:
//   'consume' (default) — the Data page's own Export button. Requires an
//   unused purchase, marks it used on success.
//   'redownload' — Settings > Billing's "Re-download". Requires only that
//   a purchase exists at all, never marks anything.
//
// Loops internally across several keyset pages per request (pagesPerBatch,
// default 5) instead of one page per client request — this is the actual
// fix for sustained 503s under heavy sequential load: each client-visible
// request used to mean one fresh connection to Neon, so a ~1M row export
// meant 45-100+ separate connections opened in quick succession. Batching
// several pages server-side per request cuts that by 5x or more, which
// matters because retries alone weren't enough — the failures were
// sustained pressure building up, not one-off blips a retry could ride out.
//
// Needs: ALTER TABLE public.data_purchases ADD COLUMN downloaded_at
// timestamptz NULL;
async function handleExport(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  let body;
  try { body = JSON.parse(await request.text()); }
  catch { return corsResponse({ error: 'Invalid JSON' }, 400, origin, env); }

  const mode = body.mode === 'redownload' ? 'redownload' : 'consume';
  const selectCols = body.selectCols || '';
  const whereClause = body.whereClause || '';
  const cursorIn = body.cursor || null;
  const pagesPerBatch = Math.min(Math.max(Number(body.pagesPerBatch) || 5, 1), 10);
  const pageSize = Math.min(Math.max(Number(body.pageSize) || 20000, 1000), 20000);

  if (!selectCols || typeof selectCols !== 'string' || !whereClause || typeof whereClause !== 'string') {
    return corsResponse({ error: 'Missing selectCols or whereClause' }, 400, origin, env);
  }
  // Defense in depth — reject anything that smells like an attempt to
  // break out of the intended SELECT-only shape, even though these pieces
  // are assembled by this app's own frontend, not raw user input.
  const suspicious = /;|--|\/\*|\bDROP\b|\bDELETE\b|\bUPDATE\b|\bINSERT\b/i;
  if (suspicious.test(selectCols) || suspicious.test(whereClause)) {
    return corsResponse({ error: 'Rejected query shape' }, 403, origin, env);
  }

  let purchaseKey;
  try {
    if (mode === 'consume') {
      const result = await neonFetch(env,
        `SELECT stripe_payment_intent_id FROM public.data_purchases
         WHERE clerk_user_id = ${sqlVal(clerkUserId)} AND downloaded_at IS NULL
         ORDER BY purchased_at DESC LIMIT 1`
      );
      purchaseKey = result.rows?.[0]?.stripe_payment_intent_id;
      if (!purchaseKey) {
        return corsResponse({ error: 'You\'ve already used this purchase\'s one-time download — buy again for a fresh export, or use Re-download in Settings > Billing to get the same one again.' }, 403, origin, env);
      }
    } else {
      const result = await neonFetch(env,
        `SELECT 1 FROM public.data_purchases WHERE clerk_user_id = ${sqlVal(clerkUserId)} LIMIT 1`
      );
      if (!(result.rows || []).length) {
        return corsResponse({ error: 'Full data export requires a one-time purchase — see Settings > Billing.' }, 403, origin, env);
      }
    }
  } catch (e) {
    console.error('[Worker] Export purchase check failed:', e.message);
    return corsResponse({ error: 'Could not verify export access — try again in a moment.' }, 500, origin, env);
  }

  const esc = s => String(s).replace(/'/g, "''");

  try {
    let allRows = [];
    let cursor = cursorIn;
    let done = false;

    for (let i = 0; i < pagesPerBatch; i++) {
      const keysetCondition = cursor
        ? `AND (COALESCE(transaction_date,filing_date), ctid) < ('${esc(cursor.date)}', '${esc(cursor.tid)}'::tid)`
        : '';
      const pageQuery = `
        SELECT ${selectCols},
               COALESCE(transaction_date,filing_date) AS _cursor_date,
               ctid::text AS _cursor_tid
        FROM public.filings
        WHERE ${whereClause} ${keysetCondition}
        ORDER BY COALESCE(transaction_date,filing_date) DESC, ctid
        LIMIT ${pageSize}
      `;
      const pageResult = await neonFetch(env, pageQuery);
      const rows = pageResult.rows || [];

      // First page of the very first batch returning zero rows is worth
      // real diagnostics — later pages returning zero just means we've
      // reached the end, which is normal and expected.
      if (rows.length === 0 && i === 0 && !cursorIn) {
        let diagnostic = { actualQuery: pageQuery };
        try {
          const total = await neonFetch(env, `SELECT COUNT(*) AS cnt FROM public.filings`);
          diagnostic.totalRowsInTable = total.rows?.[0]?.cnt;
          const sample = await neonFetch(env, `SELECT transaction_date, filing_date FROM public.filings ORDER BY filing_date DESC NULLS LAST LIMIT 3`);
          diagnostic.mostRecentDates = sample.rows;
        } catch (diagErr) {
          diagnostic.diagnosticError = diagErr.message;
        }
        console.error('[Worker] Export query returned 0 rows on first page. Diagnostic:', JSON.stringify(diagnostic));
        return corsResponse({ error: 'No matching rows.', diagnostic }, 200, origin, env);
      }

      if (rows.length > 0) {
        const last = rows[rows.length - 1];
        cursor = { date: last._cursor_date, tid: last._cursor_tid };
        allRows = allRows.concat(rows.map(({ _cursor_date, _cursor_tid, ...rest }) => rest));
      }
      if (rows.length < pageSize) { done = true; break; }
    }

    if (mode === 'consume' && purchaseKey) {
      // Mark it used only after at least one page actually succeeded —
      // a failed export shouldn't burn the one-time allowance.
      await neonFetch(env, `UPDATE public.data_purchases SET downloaded_at = now() WHERE stripe_payment_intent_id = ${sqlVal(purchaseKey)}`)
        .catch(e => console.error('[Worker] Failed to mark export consumed (non-fatal):', e.message));
    }

    return corsResponse({ rows: allRows, nextCursor: done ? null : cursor, done }, 200, origin, env);
  } catch (e) {
    return corsResponse({ error: 'Service temporarily unavailable' }, 502, origin, env);
  }
}

// Same 16 columns and date-sanitizing CASE expressions as the frontend's
// EXPORT_COLS/dateExpr in app.jsx — kept in sync manually since this runs
// server-side (the scheduled snapshot builder) where there's no client
// request to supply selectCols the way handleExport's live path works.
function exportSelectCols(todayStr) {
  const dateExpr = col => `CASE WHEN ${col}::date >= '2009-01-01'::date AND ${col}::date <= '${todayStr}'::date THEN ${col} END AS ${col}`;
  const cols = ['transaction_date','filing_date','ticker','company_name','insider_name','insider_title',
    'transaction_type','transaction_code','is_open_market','shares','price_per_share',
    'value','pct_owned_change','relationship','sector','footnotes'];
  return cols.map(c => {
    if (c === 'transaction_date' || c === 'filing_date') return dateExpr(c);
    if (c==='shares'||c==='price_per_share'||c==='value'||c==='pct_owned_change') return `${c}::float`;
    return c;
  }).join(',\n           ');
}

// ── Scheduled snapshot builder ──────────────────────────────────────────────
// Needs, in wrangler.toml:
//   [[r2_buckets]]
//   binding = "EXPORT_SNAPSHOTS"
//   bucket_name = "<your bucket name>"
//   [triggers]
//   crons = ["0 6 * * *"]   # once daily — historical data doesn't change
//                            # fast enough to need more than this
//
// Streams rows straight into R2 as NDJSON (one JSON object per line) via a
// TransformStream — never accumulates the full dataset in memory
// regardless of how large it grows, which matters because this can be
// millions of rows. Cutoff is 2 days back from today, not today itself —
// a deliberate safety buffer against any late-arriving ingestion for the
// most recent day or two, which handleExportSnapshot's live delta query
// covers anyway.
// Rows fetched (and JSON.stringify'd) per invocation. Conservative
// starting point for Workers Free's 10ms CPU budget — CPU time excludes
// time spent awaiting Neon, but every stringify call and string
// concatenation counts, and it accumulates across the whole invocation.
// This is a real tuning knob, not a guess I'm confident is exactly right:
// if invocations still fail, lower this first. If they consistently
// succeed with room to spare, it can be raised to finish the initial
// build faster.
// Now that wrangler.toml sets usage_model = "unbound" (30s CPU per
// invocation instead of Bundled's 10ms/50ms), these no longer need to be
// this conservative — raised back up so the rebuild finishes in far fewer
// ticks. History: started at 5000, dropped to 2000 while still on Bundled
// CPU limits, now raised well past the original value since 30s is orders
// of magnitude more headroom than either Bundled tier ever offered.
const RAW_CHUNK_ROWS = 10000;
// Compacting fewer raw parts per tick keeps string concatenation well under
// the Worker CPU limit, even on dense recent years where rows are larger.
// The comment below originally said "~10MB at 5 parts" — at 10 parts with
// dense data it was hitting ~40MB, which exceeds the limit. 5 is safe.
const COMPACT_GROUP_SIZE = 5;

// One small, bounded increment of the snapshot build. Meant to be called
// repeatedly (by a frequent cron, or manually for testing) — each call
// does at most one Neon fetch, one small serialization pass, and
// occasionally a compaction pass, then returns. State lives in R2
// (filings-snapshot-build-state.json) between calls, so progress survives
// across invocations and across Worker restarts.
//
// Self-paced: if the snapshot is already caught up through today (minus
// the 2-day safety buffer), this is a cheap no-op — safe to call as
// frequently as every minute without wasting real work once the initial
// build finishes and only daily increments remain.
async function continueSnapshotBuild(env) {
  if (!env.EXPORT_SNAPSHOTS) {
    return { ok: false, error: 'EXPORT_SNAPSHOTS R2 binding not configured in this environment' };
  }

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 2);
  const targetCutoff = cutoff.toISOString().split('T')[0];

  try {
    // Load in-progress state, or figure out whether a new catch-up is due.
    let state;
    const stateObj = await env.EXPORT_SNAPSHOTS.get('filings-snapshot-build-state.json');
    if (stateObj) {
      state = JSON.parse(await stateObj.text());
    } else {
      const metaObj = await env.EXPORT_SNAPSHOTS.get('filings-snapshot.meta.json');
      const meta = metaObj ? JSON.parse(await metaObj.text()) : null;
      const builtThrough = meta?.builtThrough || '2009-12-31'; // no snapshot yet — start from before the earliest backfilled data (2010)
      if (builtThrough >= targetCutoff) {
        return { ok: true, idle: true, builtThrough }; // already current, nothing to do
      }
      state = {
        fromDate: builtThrough,
        targetCutoff,
        cursor: null,
        nextRawIndex: 0,
        pendingRawKeys: [],
        nextCompactedIndex: meta?.partCount || 0,
      };
    }

    // ── Compaction check FIRST ──────────────────────────────────────────────
    // If there are enough pending raw parts, compact them and return — don't
    // ALSO do a Neon fetch in the same tick. Each operation alone fits within
    // the Worker CPU budget; doing both in one invocation intermittently
    // exceeds it (the "Exceeded CPU Limit" errors at ~every 5th tick).
    // Only take the first COMPACT_GROUP_SIZE keys — if there are more pending
    // (e.g. leftover from a previous run with a larger group size), the
    // remainder stays pending and gets compacted on the next tick.
    const shouldCompactEarly = state.pendingRawKeys.length >= COMPACT_GROUP_SIZE;
    if (shouldCompactEarly) {
      const batch = state.pendingRawKeys.slice(0, COMPACT_GROUP_SIZE);
      const rest  = state.pendingRawKeys.slice(COMPACT_GROUP_SIZE);
      const compactedKey = `filings-snapshot-parts/${String(state.nextCompactedIndex).padStart(6, '0')}.ndjson`;
      let combined = '';
      for (const key of batch) {
        const obj = await env.EXPORT_SNAPSHOTS.get(key);
        if (obj) combined += await obj.text();
      }
      await env.EXPORT_SNAPSHOTS.put(compactedKey, combined);

      for (const key of batch) {
        await env.EXPORT_SNAPSHOTS.delete(key).catch(()=>{});
      }
      state.nextCompactedIndex += 1;
      state.pendingRawKeys = rest;
      await env.EXPORT_SNAPSHOTS.put('filings-snapshot-build-state.json', JSON.stringify(state));
      return {
        ok: true, done: false,
        compactedThisTick: true,
        rawPartsSoFar: state.nextRawIndex,
        compactedPartsSoFar: state.nextCompactedIndex,
      };
    }

    // ── Fetch next chunk from Neon ────────────────────────────────────────
    const selectCols = exportSelectCols(state.targetCutoff);
    const keysetCondition = state.cursor
      ? `AND (COALESCE(transaction_date,filing_date), ctid) < ('${state.cursor.date.replace(/'/g,"''")}', '${state.cursor.tid.replace(/'/g,"''")}'::tid)`
      : '';
    const pageQuery = `
      SELECT ${selectCols},
             COALESCE(transaction_date,filing_date) AS _cursor_date,
             ctid::text AS _cursor_tid
      FROM public.filings
      WHERE COALESCE(transaction_date,filing_date)::date > '${state.fromDate}'::date
        AND COALESCE(transaction_date,filing_date)::date <= '${state.targetCutoff}'::date
        ${keysetCondition}
      ORDER BY COALESCE(transaction_date,filing_date) DESC, ctid
      LIMIT ${RAW_CHUNK_ROWS}
    `;
    const result = await neonFetch(env, pageQuery);
    const rows = result.rows || [];

    if (rows.length > 0) {
      let chunk = '';
      for (const row of rows) {
        const { _cursor_date, _cursor_tid, ...clean } = row;
        chunk += JSON.stringify(clean) + '\n';
      }
      const rawKey = `filings-snapshot-raw/${String(state.nextRawIndex).padStart(6, '0')}.ndjson`;
      await env.EXPORT_SNAPSHOTS.put(rawKey, chunk);
      state.pendingRawKeys.push(rawKey);
      state.nextRawIndex += 1;

      const last = rows[rows.length - 1];
      state.cursor = { date: last._cursor_date, tid: last._cursor_tid };
    }

    const reachedEnd = rows.length < RAW_CHUNK_ROWS;
    // Only compact here if we reached the end with leftover pending parts
    // (fewer than COMPACT_GROUP_SIZE). Normal-count compaction is handled
    // by the early check above on the NEXT tick.
    const shouldCompact = reachedEnd && state.pendingRawKeys.length > 0;

    if (shouldCompact) {
      // Final compaction — fewer than COMPACT_GROUP_SIZE pending keys remain
      // (at most 4), so this is always a small concatenation (~4-8MB max).
      const compactedKey = `filings-snapshot-parts/${String(state.nextCompactedIndex).padStart(6, '0')}.ndjson`;
      let combined = '';
      for (const key of state.pendingRawKeys) {
        const obj = await env.EXPORT_SNAPSHOTS.get(key);
        if (obj) combined += await obj.text();
      }
      await env.EXPORT_SNAPSHOTS.put(compactedKey, combined);

      for (const key of state.pendingRawKeys) {
        await env.EXPORT_SNAPSHOTS.delete(key).catch(()=>{});
      }
      state.nextCompactedIndex += 1;
      state.pendingRawKeys = [];
    }

    if (reachedEnd) {
      await env.EXPORT_SNAPSHOTS.put('filings-snapshot.meta.json', JSON.stringify({
        builtThrough: state.targetCutoff,
        partCount: state.nextCompactedIndex,
        updatedAt: new Date().toISOString(),
      }));
      await env.EXPORT_SNAPSHOTS.delete('filings-snapshot-build-state.json').catch(()=>{});
      console.log(`[Worker] Snapshot caught up through ${state.targetCutoff}, ${state.nextCompactedIndex} parts.`);
      return { ok: true, done: true, builtThrough: state.targetCutoff, parts: state.nextCompactedIndex };
    }

    await env.EXPORT_SNAPSHOTS.put('filings-snapshot-build-state.json', JSON.stringify(state));
    return { ok: true, done: false, rowsThisStep: rows.length, rawPartsSoFar: state.nextRawIndex, compactedPartsSoFar: state.nextCompactedIndex };
  } catch (e) {
    console.error('[Worker] Snapshot build step failed:', e.message, e.stack?.slice(0, 500));
    return { ok: false, error: e.message };
  }
}

// ── Serves the pre-built snapshot + a small live delta ──────────────────────
// Same purchase-check semantics as handleExport (consume vs redownload).
// If no snapshot has been built yet (R2 not configured, or the first cron
// run hasn't happened), returns snapshot_not_ready so the frontend can
// fall back to the older, slower-but-always-available /export batching
// path rather than fail outright.
async function handleExportSnapshot(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  let body;
  try { body = JSON.parse(await request.text()); }
  catch { return corsResponse({ error: 'Invalid JSON' }, 400, origin, env); }
  const mode = body.mode === 'redownload' ? 'redownload' : 'consume';

  if (!env.EXPORT_SNAPSHOTS) {
    return corsResponse({ error: 'snapshot_not_ready' }, 200, origin, env);
  }

  let purchaseKey;
  try {
    if (mode === 'consume') {
      const result = await neonFetch(env,
        `SELECT stripe_payment_intent_id FROM public.data_purchases
         WHERE clerk_user_id = ${sqlVal(clerkUserId)} AND downloaded_at IS NULL
         ORDER BY purchased_at DESC LIMIT 1`
      );
      purchaseKey = result.rows?.[0]?.stripe_payment_intent_id;
      if (!purchaseKey) {
        return corsResponse({ error: 'You\'ve already used this purchase\'s one-time download — buy again for a fresh export, or use Re-download in Settings > Billing to get the same one again.' }, 403, origin, env);
      }
    } else {
      const result = await neonFetch(env,
        `SELECT 1 FROM public.data_purchases WHERE clerk_user_id = ${sqlVal(clerkUserId)} LIMIT 1`
      );
      if (!(result.rows || []).length) {
        return corsResponse({ error: 'Full data export requires a one-time purchase — see Settings > Billing.' }, 403, origin, env);
      }
    }
  } catch (e) {
    console.error('[Worker] Export purchase check failed:', e.message);
    return corsResponse({ error: 'Could not verify export access — try again in a moment.' }, 500, origin, env);
  }

  let meta;
  try {
    const metaObj = await env.EXPORT_SNAPSHOTS.get('filings-snapshot.meta.json');
    if (!metaObj) return corsResponse({ error: 'snapshot_not_ready' }, 200, origin, env);
    meta = JSON.parse(await metaObj.text());
  } catch (e) {
    return corsResponse({ error: 'snapshot_not_ready' }, 200, origin, env);
  }
  if (!meta.partCount) return corsResponse({ error: 'snapshot_not_ready' }, 200, origin, env);

  // The only live query in this whole path — everything up to the
  // snapshot's cutoff already came from R2 above. This is a few thousand
  // rows at most (a couple of days of ingestion), not millions, so it
  // doesn't need pagination or batching at all.
  const today = new Date().toISOString().split('T')[0];
  const deltaQuery = `
    SELECT ${exportSelectCols(today)}
    FROM public.filings
    WHERE COALESCE(transaction_date,filing_date)::date > '${meta.builtThrough}'::date
    ORDER BY COALESCE(transaction_date,filing_date) DESC
  `;
  let deltaRows = [];
  try {
    const deltaResult = await neonFetch(env, deltaQuery);
    deltaRows = deltaResult.rows || [];
  } catch (e) {
    console.error('[Worker] Delta query failed (serving snapshot without it):', e.message);
    // Snapshot itself is still good — degrade to slightly-stale data
    // rather than failing the whole export over the small live piece.
  }

  if (mode === 'consume' && purchaseKey) {
    await neonFetch(env, `UPDATE public.data_purchases SET downloaded_at = now() WHERE stripe_payment_intent_id = ${sqlVal(purchaseKey)}`)
      .catch(e => console.error('[Worker] Failed to mark export consumed (non-fatal):', e.message));
  }

  // Stream each compacted part straight through in order (passthrough —
  // never buffered into Worker memory), then the small live delta
  // appended as extra NDJSON lines at the end. meta.partCount is kept
  // deliberately small (compaction groups many small raw pieces into
  // fewer, larger ones) specifically so this stays well under the
  // 50-subrequests-per-request limit on Workers Free.
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  (async () => {
    try {
      for (let i = 0; i < meta.partCount; i++) {
        const partKey = `filings-snapshot-parts/${String(i).padStart(6, '0')}.ndjson`;
        const partObj = await env.EXPORT_SNAPSHOTS.get(partKey);
        if (!partObj) continue; // shouldn't happen, but one missing part shouldn't kill the whole export
        const reader = partObj.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          await writer.write(value);
        }
      }
      let deltaChunk = '';
      for (const row of deltaRows) deltaChunk += JSON.stringify(row) + '\n';
      if (deltaChunk) await writer.write(encoder.encode(deltaChunk));
    } catch (e) {
      console.error('[Worker] Snapshot stream-through failed:', e.message);
    } finally {
      await writer.close().catch(()=>{});
    }
  })();

  return new Response(readable, {
    status: 200,
    headers: { ...corsHeaders(origin, env), 'Content-Type': 'application/x-ndjson' },
  });
}


async function handlePrefs(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  // GET — load current prefs
  if (request.method === 'GET') {
    try {
      const result = await neonFetch(env, `
        SELECT daily_digest, weekly_digest,
               digest_top_signals, digest_congressional, digest_corporate,
               digest_watchlist_only, digest_min_conviction,
               digest_max_signals, digest_min_value,
               instant_watchlist_ticker, instant_followed_insider,
               instant_high_conviction, instant_reversal,
               instant_min_value, instant_high_conviction_threshold,
               onboarded_at
        FROM public.user_preferences
        WHERE clerk_user_id = ${sqlVal(clerkUserId)}
      `);
      return corsResponse({ prefs: result.rows?.[0] || null }, 200, origin, env);
    } catch (e) {
      return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
    }
  }

  // POST — save prefs
  if (request.method === 'POST') {
    if (!(await isProServerSide(env, clerkUserId))) {
      return corsResponse({ error: 'Notification settings are a Pro feature' }, 403, origin, env);
    }
    let body;
    try { body = await request.json(); } catch { return corsResponse({ error: 'Invalid JSON' }, 400, origin, env); }

    const b = (v) => v ? 'TRUE' : 'FALSE';
    // Settings sends the real 0-100 scale (0/25/40/60/75). This used to only
    // accept 'any'|'medium'|'high', so every numeric save fell through to
    // 'any' and the filter never did anything. Stored as text (column type
    // unchanged), legacy words mapped for old clients.
    const LEGACY_CONV = { any: 0, medium: 40, high: 60 };
    const convRaw = body.digest_min_conviction in LEGACY_CONV ? LEGACY_CONV[body.digest_min_conviction] : Number(body.digest_min_conviction);
    const conviction = String(Number.isFinite(convRaw) ? Math.min(100, Math.max(0, Math.round(convRaw))) : 0);
    // Numeric fields — clamp to sane non-negative values rather than trust the client outright.
    const n = (v, fallback=0) => { const num = Number(v); return Number.isFinite(num) && num >= 0 ? num : fallback; };
    const maxSignals   = n(body.digest_max_signals, 10);
    const digestMinVal = n(body.digest_min_value, 0);
    const instantMinVal = n(body.instant_min_value, 0);
    const hcThreshold  = n(body.instant_high_conviction_threshold, 1000000);

    // Pull the email from Clerk directly rather than trusting the client —
    // this is what alerts actually get sent to, so it shouldn't be spoofable
    // and shouldn't silently go stale if the user's email changes elsewhere.
    let email = null;
    if (env.CLERK_SECRET_KEY) {
      try {
        const r = await fetch(`https://api.clerk.com/v1/users/${clerkUserId}`, {
          headers: { 'Authorization': `Bearer ${env.CLERK_SECRET_KEY}` },
        });
        const u = await r.json();
        const primaryId = u.primary_email_address_id;
        email = u.email_addresses?.find(e => e.id === primaryId)?.email_address
             || u.email_addresses?.[0]?.email_address || null;
      } catch (e) {
        console.error('[Worker] Failed to fetch email from Clerk:', e.message);
      }
    }
    if (!email) return corsResponse({ error: 'Could not verify your account email — try again' }, 500, origin, env);

    try {
      await neonFetch(env, `
        INSERT INTO public.user_preferences
          (clerk_user_id, email, daily_digest, weekly_digest,
           digest_top_signals, digest_congressional, digest_corporate,
           digest_watchlist_only, digest_min_conviction, digest_max_signals, digest_min_value,
           instant_watchlist_ticker, instant_followed_insider,
           instant_high_conviction, instant_reversal,
           instant_min_value, instant_high_conviction_threshold, updated_at)
        VALUES (
          ${sqlVal(clerkUserId)}, ${sqlVal(email)}, ${b(body.daily_digest)}, ${b(body.weekly_digest)},
          ${b(body.digest_top_signals)}, ${b(body.digest_congressional)}, ${b(body.digest_corporate)},
          ${b(body.digest_watchlist_only)}, ${sqlVal(conviction)}, ${maxSignals}, ${digestMinVal},
          ${b(body.instant_watchlist_ticker)}, ${b(body.instant_followed_insider)},
          ${b(body.instant_high_conviction)}, ${b(body.instant_reversal)},
          ${instantMinVal}, ${hcThreshold}, now()
        )
        ON CONFLICT (clerk_user_id) DO UPDATE SET
          email                              = EXCLUDED.email,
          daily_digest                       = EXCLUDED.daily_digest,
          weekly_digest                      = EXCLUDED.weekly_digest,
          digest_top_signals                 = EXCLUDED.digest_top_signals,
          digest_congressional               = EXCLUDED.digest_congressional,
          digest_corporate                   = EXCLUDED.digest_corporate,
          digest_watchlist_only              = EXCLUDED.digest_watchlist_only,
          digest_min_conviction              = EXCLUDED.digest_min_conviction,
          digest_max_signals                 = EXCLUDED.digest_max_signals,
          digest_min_value                   = EXCLUDED.digest_min_value,
          instant_watchlist_ticker           = EXCLUDED.instant_watchlist_ticker,
          instant_followed_insider           = EXCLUDED.instant_followed_insider,
          instant_high_conviction            = EXCLUDED.instant_high_conviction,
          instant_reversal                   = EXCLUDED.instant_reversal,
          instant_min_value                  = EXCLUDED.instant_min_value,
          instant_high_conviction_threshold  = EXCLUDED.instant_high_conviction_threshold,
          email_unsubscribed_at              = CASE WHEN EXCLUDED.daily_digest OR EXCLUDED.weekly_digest
                                                    THEN NULL ELSE public.user_preferences.email_unsubscribed_at END,
          updated_at                         = now()
      `);
      return corsResponse({ ok: true }, 200, origin, env);
    } catch (e) {
      return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
    }
  }

  return corsResponse({ error: 'Method not allowed' }, 405, origin, env);
}

// ── Send a one-off test email — lets a user verify Resend delivery and their
// email address are actually working, without waiting for a real trigger.
// Pro-gated, same as the notification system itself.
// Reusable server-side Pro check — the actual enforcement boundary, not
// just the client-side UI hiding a button. Any authenticated user can call
// a Worker route directly regardless of what the frontend shows them, so
// gating has to happen here too, not only in app.jsx.
async function isProServerSide(env, clerkUserId) {
  // plan is the source of truth. The webhook sets plan='free' when a
  // subscription is deleted or goes non-live, so plan='pro' already
  // means either (a) an active Stripe subscription or (b) a manually
  // comped row — either way, they're in. No status check needed.
  const subResult = await neonFetch(env,
    `SELECT plan FROM public.subscriptions WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
  );
  return subResult.rows?.[0]?.plan === 'pro';
}

async function handleTestEmail(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  try {
    if (!(await isProServerSide(env, clerkUserId))) {
      return corsResponse({ error: 'Test emails are a Pro feature' }, 403, origin, env);
    }

    if (!env.RESEND_API_KEY) {
      return corsResponse({ error: 'Email sending is not configured on this Worker yet' }, 500, origin, env);
    }

    let email = null;
    if (env.CLERK_SECRET_KEY) {
      const r = await fetch(`https://api.clerk.com/v1/users/${clerkUserId}`, {
        headers: { 'Authorization': `Bearer ${env.CLERK_SECRET_KEY}` },
      });
      const u = await r.json();
      const primaryId = u.primary_email_address_id;
      email = u.email_addresses?.find(e => e.id === primaryId)?.email_address
           || u.email_addresses?.[0]?.email_address || null;
    }
    if (!email) return corsResponse({ error: 'Could not verify your account email' }, 500, origin, env);

    const m = testEmail({ appUrl: env.APP_URL || 'https://seli.app', address: env.MAILING_ADDRESS || '' });
    try {
      await sendEmail(env, { to: email, subject: m.subject, html: m.html, tag: 'test' });
    } catch (e) {
      console.error('[Worker] Test email failed:', e.message);
      return corsResponse({ error: 'Resend rejected the send — check Worker secrets' }, 502, origin, env);
    }

    return corsResponse({ ok: true, sentTo: email }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] test-email failed:', e.message);
    return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
  }
}

// ── Email lifecycle helpers ──────────────────────────────────────────────────
// Everything below backs the welcome email + free-tier weekly digest
// (db/send_welcome.py, db/send_digests.py).

// Primary email + first name + signup time straight from Clerk. Same lookup
// handlePrefs already does, pulled out so the new routes don't copy it again.
async function clerkProfile(env, clerkUserId) {
  if (!env.CLERK_SECRET_KEY) return null;
  const r = await fetch(`https://api.clerk.com/v1/users/${clerkUserId}`, {
    headers: { 'Authorization': `Bearer ${env.CLERK_SECRET_KEY}` },
  });
  if (!r.ok) return null;
  const u = await r.json();
  const email = u.email_addresses?.find(e => e.id === u.primary_email_address_id)?.email_address
             || u.email_addresses?.[0]?.email_address || null;
  if (!email) return null;
  return { email, firstName: (u.first_name || '').trim().slice(0, 60) || null, createdMs: Number(u.created_at) || Date.now() };
}

// Insert a row with sane digest defaults if none exists; otherwise just
// refresh email/name and backfill signed_up_at. Never touches an existing
// user's digest or alert settings. Every column /prefs writes is set
// explicitly on insert so this can't trip a NOT NULL without a default.
async function ensurePrefsRow(env, clerkUserId, email, firstName, signedUpMs) {
  const ms = Number.isFinite(signedUpMs) ? Math.floor(signedUpMs) : Date.now();
  await neonFetch(env, `
    INSERT INTO public.user_preferences
      (clerk_user_id, email, first_name, signed_up_at,
       daily_digest, weekly_digest,
       digest_top_signals, digest_congressional, digest_corporate,
       digest_watchlist_only, digest_min_conviction, digest_max_signals, digest_min_value,
       instant_watchlist_ticker, instant_followed_insider,
       instant_high_conviction, instant_reversal,
       instant_min_value, instant_high_conviction_threshold, updated_at)
    VALUES (
      ${sqlVal(clerkUserId)}, ${sqlVal(email)}, ${sqlVal(firstName)}, to_timestamp(${ms} / 1000.0),
      FALSE, TRUE,
      TRUE, TRUE, TRUE,
      FALSE, '0', 10, 0,
      FALSE, FALSE, FALSE, FALSE,
      0, 1000000, now()
    )
    ON CONFLICT (clerk_user_id) DO UPDATE SET
      email        = EXCLUDED.email,
      first_name   = COALESCE(EXCLUDED.first_name, public.user_preferences.first_name),
      signed_up_at = COALESCE(public.user_preferences.signed_up_at, EXCLUDED.signed_up_at),
      updated_at   = now()
  `);
}

// POST { weekly_digest: bool } for any signed-in user.
async function handleDigestToggle(request, env, origin) {
  if (request.method !== 'POST') return corsResponse({ error: 'Method not allowed' }, 405, origin, env);
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);
  let body;
  try { body = await request.json(); } catch { return corsResponse({ error: 'Invalid JSON' }, 400, origin, env); }
  if (typeof body.weekly_digest !== 'boolean') return corsResponse({ error: 'weekly_digest must be true or false' }, 400, origin, env);
  try {
    const p = await clerkProfile(env, clerkUserId);
    if (!p) return corsResponse({ error: 'Could not verify your account email, try again' }, 500, origin, env);
    await ensurePrefsRow(env, clerkUserId, p.email, p.firstName, p.createdMs);
    await neonFetch(env, `
      UPDATE public.user_preferences
         SET weekly_digest = ${body.weekly_digest ? 'TRUE' : 'FALSE'},
             email_unsubscribed_at = ${body.weekly_digest ? 'NULL' : 'email_unsubscribed_at'},
             updated_at = now()
       WHERE clerk_user_id = ${sqlVal(clerkUserId)}
    `);
    return corsResponse({ ok: true, weekly_digest: body.weekly_digest }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] /prefs/digest failed:', e.message);
    return corsResponse({ error: 'Something went wrong, try again' }, 500, origin, env);
  }
}

// POST { weekly_digest?: bool, skipped?: bool } when onboarding finishes or
// is skipped. Records onboarded_at once (first completion wins) and makes
// sure the row exists even if the Clerk user.created webhook never fired.
async function handleOnboardComplete(request, env, origin) {
  if (request.method !== 'POST') return corsResponse({ error: 'Method not allowed' }, 405, origin, env);
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);
  let body = {};
  try { body = await request.json(); } catch {}
  try {
    const p = await clerkProfile(env, clerkUserId);
    if (!p) return corsResponse({ error: 'Could not verify your account email, try again' }, 500, origin, env);
    await ensurePrefsRow(env, clerkUserId, p.email, p.firstName, p.createdMs);
    const digestSet = typeof body.weekly_digest === 'boolean'
      ? `, weekly_digest = ${body.weekly_digest ? 'TRUE' : 'FALSE'}${body.weekly_digest ? ', email_unsubscribed_at = NULL' : ''}`
      : '';
    await neonFetch(env, `
      UPDATE public.user_preferences
         SET onboarded_at = COALESCE(onboarded_at, now())${digestSet}, updated_at = now()
       WHERE clerk_user_id = ${sqlVal(clerkUserId)}
    `);
    return corsResponse({ ok: true }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] /onboard/complete failed:', e.message);
    return corsResponse({ error: 'Something went wrong, try again' }, 500, origin, env);
  }
}

// HMAC-SHA256(EMAIL_LINK_SECRET, "<kind>:<clerk_user_id>"), base64url, no
// padding. db/email_kit.py computes the exact same thing. Wrangler secret:
//   wrangler secret put EMAIL_LINK_SECRET   (any long random string; same
//   value goes in the GitHub Actions secret the Python scripts read)
async function emailLinkSig(env, kind, clerkUserId) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(env.EMAIL_LINK_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${kind}:${clerkUserId}`));
  return btoa(String.fromCharCode(...new Uint8Array(mac))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unsubPage(title, bodyHtml) {
  return new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${title} · Seli</title></head>
<body style="margin:0;background:#F3F4F6;font-family:Inter,-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#111827;">
<div style="max-width:440px;margin:48px auto;padding:0 16px;">
<div style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.06);">
<div style="height:4px;background:linear-gradient(90deg,#5A4FE8,#4338C9 60%,#3FBFA0);"></div>
<div style="padding:28px 26px;">
<div style="font-weight:800;font-size:18px;letter-spacing:-.3px;margin-bottom:18px;">Seli</div>
${bodyHtml}
</div></div></div></body></html>`, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

// GET  /email/unsubscribe?u=<uid>&k=<digest|alerts>&t=<sig>  -> confirm page
// POST same URL                                             -> do it
//   (form post from the confirm page, or RFC 8058 one-click from the inbox)
// POST with action=resubscribe                              -> undo
// GET never changes anything: corporate link scanners (Outlook Safe Links
// etc.) prefetch every URL in an email, and a GET that unsubscribed would
// silently opt people out.
async function handleEmailUnsubscribe(request, env, url) {
  const uid = url.searchParams.get('u') || '';
  const kind = url.searchParams.get('k') === 'alerts' ? 'alerts' : 'digest';
  const sig = url.searchParams.get('t') || '';
  const bad = () => unsubPage('Link expired', `<p style="font-size:14px;line-height:1.6;margin:0;">That link doesn't look right. You can turn emails off any time in <a href="https://seli.app/settings?section=notifications" style="color:#5A4FE8;">Settings</a>.</p>`);
  if (!env.EMAIL_LINK_SECRET || !/^user_[A-Za-z0-9]+$/.test(uid)) return bad();
  const expected = await emailLinkSig(env, kind, uid);
  let diff = expected.length !== sig.length ? 1 : 0;
  for (let i = 0; i < Math.max(expected.length, sig.length); i++) diff |= (expected.charCodeAt(i) || 0) ^ (sig.charCodeAt(i) || 0);
  if (diff !== 0) return bad();

  const what = kind === 'alerts' ? 'instant alerts' : 'the weekly digest and other Seli emails';
  const self = `${url.pathname}?${url.searchParams.toString()}`;
  const btn = (label, action, primary) => `<form method="POST" action="${self}" style="margin:18px 0 0;">
<input type="hidden" name="action" value="${action}">
<button type="submit" style="font:600 14px Inter,Arial,sans-serif;padding:11px 20px;border-radius:8px;border:${primary ? '0' : '1px solid #E5E7EB'};background:${primary ? '#5A4FE8' : '#fff'};color:${primary ? '#fff' : '#111827'};cursor:pointer;">${label}</button></form>`;

  if (request.method === 'GET') {
    return unsubPage('Unsubscribe', `<p style="font-size:15px;line-height:1.6;margin:0;">Stop getting ${what}?</p>${btn('Unsubscribe', 'unsubscribe', true)}`);
  }
  if (request.method !== 'POST') return unsubPage('Unsubscribe', '<p>Method not allowed.</p>');

  let action = 'unsubscribe';
  try {
    const form = await request.formData();
    if (form.get('action') === 'resubscribe') action = 'resubscribe';
  } catch {} // one-click posts are form-encoded too; anything unparseable = unsubscribe

  try {
    if (kind === 'alerts') {
      await neonFetch(env, action === 'resubscribe'
        ? `UPDATE public.user_preferences SET instant_watchlist_ticker = TRUE, updated_at = now() WHERE clerk_user_id = ${sqlVal(uid)}`
        : `UPDATE public.user_preferences SET instant_watchlist_ticker = FALSE, instant_followed_insider = FALSE, instant_high_conviction = FALSE, instant_reversal = FALSE, updated_at = now() WHERE clerk_user_id = ${sqlVal(uid)}`);
    } else {
      await neonFetch(env, action === 'resubscribe'
        ? `UPDATE public.user_preferences SET weekly_digest = TRUE, email_unsubscribed_at = NULL, updated_at = now() WHERE clerk_user_id = ${sqlVal(uid)}`
        : `UPDATE public.user_preferences SET weekly_digest = FALSE, daily_digest = FALSE, email_unsubscribed_at = now(), updated_at = now() WHERE clerk_user_id = ${sqlVal(uid)}`);
    }
  } catch (e) {
    console.error('[Worker] unsubscribe failed:', e.message);
    return unsubPage('Something broke', `<p style="font-size:14px;line-height:1.6;margin:0;">Couldn't save that. Try again in a minute, or turn emails off in <a href="https://seli.app/settings?section=notifications" style="color:#5A4FE8;">Settings</a>.</p>`);
  }

  if (action === 'resubscribe') {
    return unsubPage('Back on', `<p style="font-size:15px;line-height:1.6;margin:0;">You're back on. ${kind === 'alerts' ? 'Watchlist alerts are on again. Fine-tune the rest in Settings.' : 'Next digest lands Sunday evening.'}</p>`);
  }
  return unsubPage('Unsubscribed', `<p style="font-size:15px;line-height:1.6;margin:0 0 4px;">Done. No more ${what}.</p>
<p style="font-size:13px;line-height:1.6;color:#6B7280;margin:0;">Your account and watchlist aren't touched.</p>${btn('Actually, turn it back on', 'resubscribe', false)}`);
}

async function handleWatchlist(request, env, origin) {
  // Now uses the same verified-JWT check as billing/prefs — this previously
  // used a plain unverified decode, flagged early on but never fixed until now.
  const userId = await verifiedUserId(request, env);
  if (!userId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  // GET — load watchlist
  if (request.method === 'GET') {
    try {
      let result;
      try {
        result = await neonFetch(env,
          `SELECT item_type, item_value, alerts FROM public.user_watchlist WHERE clerk_user_id=${sqlVal(userId)} ORDER BY added_at DESC`
        );
      } catch (e) {
        // user_watchlist.alerts doesn't exist until db/migrations/2026-09-29_research_pages.sql runs
        if (!/alerts/.test(e.message)) throw e;
        result = await neonFetch(env,
          `SELECT item_type, item_value, TRUE AS alerts FROM public.user_watchlist WHERE clerk_user_id=${sqlVal(userId)} ORDER BY added_at DESC`
        );
      }
      return corsResponse({ items: result.rows || [] }, 200, origin, env);
    } catch (e) {
      console.error('[Worker] watchlist GET failed:', e.message);
      return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
    }
  }

  // POST — add or remove item
  if (request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return corsResponse({ error: 'Invalid JSON' }, 400, origin, env); }
    const { action, item_type, item_value } = body;
    if (!['add','remove','alerts','limit'].includes(action))   return corsResponse({ error: 'Invalid action' }, 400, origin, env);
    // Only gate 'add' — same principle as SnapTrade's disconnect staying
    // ungated: removing something should always be allowed regardless of
    // plan (it shrinks usage, not grows it), so a downgraded user isn't
    // trapped unable to clean up their own list.
    if (!['ticker','insider'].includes(item_type)) return corsResponse({ error: 'Invalid item_type' }, 400, origin, env);
    // Free tier: up to FREE_WATCHLIST_LIMIT tickers, stored server-side like
    // Pro. This used to be Pro-only, which meant free watchlists lived only
    // in localStorage and every email script saw free users as having an
    // empty watchlist. Following insiders stays Pro. The cap is enforced
    // here, not just in the UI.
    if (!item_value || typeof item_value !== 'string') return corsResponse({ error: 'Missing item_value' }, 400, origin, env);
    // Free tier: 3 watched things total, stocks or people. Stocks and people
    // are watched the same way now (one Watch button), so the cap counts both.
    // The weekly digest already covers followed insiders for everyone.
    // 'limit': the page blocked a free user's 4th add and showed the Pro
    // pitch. Noted (once a day per item) for the "you tried to add X" email
    // (db/send_lifecycle.py, lc_free_limit). Never changes the watchlist,
    // and a missing user_events table just means nothing is noted.
    if (action === 'limit') {
      await recordUserEvent(env, userId, 'free_limit', `${item_type}:${item_value.slice(0, 200)}`);
      return corsResponse({ ok: true }, 200, origin, env);
    }
    if (action==='add' && !(await isProServerSide(env, userId))) {
      const FREE_WATCHLIST_LIMIT = 10;
      const cnt = await neonFetch(env,
        `SELECT COUNT(*)::int AS n FROM public.user_watchlist WHERE clerk_user_id=${sqlVal(userId)} AND NOT (item_type=${sqlVal(item_type)} AND item_value = ${sqlVal(item_value.slice(0,200))})`);
      if ((cnt.rows?.[0]?.n ?? 0) >= FREE_WATCHLIST_LIMIT) {
        await recordUserEvent(env, userId, 'free_limit', `${item_type}:${item_value.slice(0, 200)}`);
        return corsResponse({ error: 'Free watchlist is full (10 items)', limit: FREE_WATCHLIST_LIMIT }, 403, origin, env);
      }
    }

    const val = item_value.slice(0,200);

    try {
      if (action === 'alerts') {
        // Per-item same-day alerts. Needs user_watchlist.alerts (see migration).
        await neonFetch(env, `
          UPDATE public.user_watchlist SET alerts = ${body.alerts ? 'TRUE' : 'FALSE'}
          WHERE clerk_user_id=${sqlVal(userId)} AND item_type=${sqlVal(item_type)} AND item_value=${sqlVal(val)}
        `);
      } else if (action === 'add') {
        await neonFetch(env, `
          INSERT INTO public.user_watchlist (clerk_user_id, item_type, item_value)
          VALUES (${sqlVal(userId)}, ${sqlVal(item_type)}, ${sqlVal(val)})
          ON CONFLICT (clerk_user_id, item_type, item_value) DO NOTHING
        `);
      } else {
        await neonFetch(env, `
          DELETE FROM public.user_watchlist
          WHERE clerk_user_id=${sqlVal(userId)} AND item_type=${sqlVal(item_type)} AND item_value=${sqlVal(val)}
        `);
      }
      return corsResponse({ ok: true }, 200, origin, env);
    } catch (e) {
      console.error('[Worker] watchlist POST failed:', e.message);
      return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
    }
  }

  return corsResponse({ error: 'Method not allowed' }, 405, origin, env);
}

// ── Beta feedback ────────────────────────────────────────────────────────
// Needs, once:
//   ALTER TABLE public.user_feedback
//     ADD COLUMN IF NOT EXISTS summary TEXT,
//     ADD COLUMN IF NOT EXISTS screenshot_keys JSONB;
// Screenshots ride along in the same JSON POST as base64 data URLs (pasted
// or attached client-side — see FeedbackModal) and land in the same
// EXPORT_SNAPSHOTS R2 bucket already bound for CSV exports, under a
// feedback/ prefix, rather than provisioning a second bucket just for a
// beta feedback form. Only the R2 keys go into Postgres, never the image
// bytes themselves — pull the actual images from the R2 dashboard by key.
const FEEDBACK_MAX_SCREENSHOTS = 4;
const FEEDBACK_MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024; // 5MB, matches the client-side cap
const FEEDBACK_ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

async function handleFeedback(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  let body;
  try { body = await request.json(); } catch { return corsResponse({ error: 'Invalid JSON' }, 400, origin, env); }
  const summary = (body.summary || '').trim().slice(0, 200);
  const message = (body.message || '').trim().slice(0, 5000);
  if (!summary) return corsResponse({ error: 'A short summary is required' }, 400, origin, env);
  if (!message) return corsResponse({ error: 'Feedback details are required' }, 400, origin, env);
  const page = (body.page || '').slice(0, 100);
  const screenshotsIn = Array.isArray(body.screenshots) ? body.screenshots.slice(0, FEEDBACK_MAX_SCREENSHOTS) : [];

  // Pull email the same way other routes do — not required to store
  // feedback, but makes following up with someone about their own report
  // far easier than matching by user ID alone.
  let email = null;
  if (env.CLERK_SECRET_KEY) {
    try {
      const r = await fetch(`https://api.clerk.com/v1/users/${clerkUserId}`, {
        headers: { 'Authorization': `Bearer ${env.CLERK_SECRET_KEY}` },
      });
      const u = await r.json();
      const primaryId = u.primary_email_address_id;
      email = u.email_addresses?.find(e => e.id === primaryId)?.email_address
           || u.email_addresses?.[0]?.email_address || null;
    } catch (e) {
      console.error('[Worker] Failed to fetch email for feedback (non-fatal):', e.message);
    }
  }

  // Screenshots are best-effort — a bad/oversized image or a missing R2
  // binding should never block the text feedback from saving.
  const feedbackId = crypto.randomUUID();
  const screenshotKeys = [];
  if (screenshotsIn.length && !env.EXPORT_SNAPSHOTS) {
    console.error('[Worker] Feedback screenshots submitted but EXPORT_SNAPSHOTS R2 binding is not configured — dropping them, keeping the text feedback.');
  }
  if (env.EXPORT_SNAPSHOTS) {
    for (let i = 0; i < screenshotsIn.length; i++) {
      const shot = screenshotsIn[i] || {};
      const dataUrl = typeof shot.data === 'string' ? shot.data : '';
      const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
      if (!match) continue;
      const [, mime, b64] = match;
      if (!FEEDBACK_ALLOWED_MIME.has(mime)) continue;
      let bytes;
      try { bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); } catch { continue; }
      if (!bytes.byteLength || bytes.byteLength > FEEDBACK_MAX_SCREENSHOT_BYTES) continue;
      const ext = mime.split('/')[1] || 'png';
      const key = `feedback/${feedbackId}/${i}.${ext}`;
      try {
        await env.EXPORT_SNAPSHOTS.put(key, bytes, { httpMetadata: { contentType: mime } });
        screenshotKeys.push(key);
      } catch (e) {
        console.error('[Worker] Failed to store feedback screenshot (non-fatal):', e.message);
      }
    }
  }

  try {
    await neonFetch(env, `
      INSERT INTO public.user_feedback (clerk_user_id, email, summary, message, page, screenshot_keys, created_at)
      VALUES (${sqlVal(clerkUserId)}, ${sqlVal(email)}, ${sqlVal(summary)}, ${sqlVal(message)}, ${sqlVal(page)}, ${sqlVal(JSON.stringify(screenshotKeys))}::jsonb, now())
    `);
    return corsResponse({ ok: true }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] Failed to store feedback:', e.message);
    return corsResponse({ error: 'Could not save your feedback — try again in a moment.' }, 500, origin, env);
  }
}


// ── SnapTrade — real per-user portfolio linking ─────────────────────────────
//
// Security model, read this before touching any of these functions:
//
//   getSnapTradeConnection() is the ONLY function in this entire file
//   allowed to read secret_ciphertext/secret_iv and decrypt them. Every
//   other function that needs to make an authenticated SnapTrade API call
//   goes through it — never query those columns directly elsewhere, and
//   never inline decryptSecret() calls anywhere else. One audited path.
//
//   Every other read (status, anything that could end up in a response sent
//   to a browser) queries portfolio_connections_public — the view defined
//   in 007_portfolio_connections.sql that structurally excludes the secret
//   columns. This isn't just "remember not to SELECT that column" — the
//   view doesn't have it, so there's nothing to accidentally select.
//
//   The decrypted plaintext secret must never be logged, never placed in
//   any object returned via corsResponse, and should go out of scope
//   immediately after the one SnapTrade API call that needs it.
//
//   SNAPTRADE_ENCRYPTION_KEY (Worker secret, base64, 32 bytes) must be
//   distinct from every other secret in this Worker — CLERK_SECRET_KEY,
//   STRIPE_SECRET_KEY, etc. — so a leak of any one of them doesn't also
//   compromise this one.

// Records that the user opened Seli with a linked brokerage. Throttled to one
// write an hour; never blocks the request it's called from.
function touchPortfolioSeen(env, clerkUserId) {
  neonFetch(env, `
    UPDATE public.portfolio_connections SET last_seen_at = now()
     WHERE clerk_user_id = ${sqlVal(clerkUserId)}
       AND (last_seen_at IS NULL OR last_seen_at < now() - interval '1 hour')`)
    .catch(e => console.error('[Worker] last_seen_at update failed (run the portfolio migration?):', e.message));
}

// Daily cleanup (6am cron). SnapTrade bills per connected user per month, so:
//  - active links with no Seli visit in PORTFOLIO_IDLE_DAYS are unlinked
//  - links left 'pending' for over a day (user closed the SnapTrade window)
//    are removed too
// The SnapTrade user is deleted first; our row is only removed once that
// succeeds (or SnapTrade says it's already gone), so nothing is left billing.
const PORTFOLIO_IDLE_DAYS = 30;
async function prunePortfolioLinks(env) {
  if (!env.SNAPTRADE_ENCRYPTION_KEY) return { skipped: 'not configured' };
  const rows = (await neonFetch(env, `
    SELECT clerk_user_id, status FROM public.portfolio_connections
     WHERE (status = 'active' AND COALESCE(last_seen_at, connected_at, updated_at) < now() - interval '${PORTFOLIO_IDLE_DAYS} days')
        OR (status <> 'active' AND updated_at < now() - interval '1 day')
     ORDER BY updated_at
     LIMIT 50`)).rows || [];
  let removed = 0, failed = 0;
  for (const r of rows) {
    try {
      const conn = await getSnapTradeConnection(env, r.clerk_user_id, { anyStatus: true });
      if (conn) {
        try {
          await signSnapTradeRequest(env, 'DELETE', '/api/v1/snapTrade/deleteUser', { query: { userId: conn.snapTradeUserId } });
        } catch (e) {
          if (!/\(404\)|not found|does not exist/i.test(e.message)) throw e;
        }
      }
      await neonFetch(env, `DELETE FROM public.portfolio_connections WHERE clerk_user_id = ${sqlVal(r.clerk_user_id)}`);
      removed++;
      console.log(`[Scheduled] unlinked ${r.status} brokerage for ${r.clerk_user_id}`);
    } catch (e) {
      failed++;
      console.error(`[Scheduled] brokerage cleanup failed for ${r.clerk_user_id} (will retry tomorrow):`, e.message);
    }
  }
  return { checked: rows.length, removed, failed };
}

// The one authorized function that ever reads+decrypts a stored secret.
async function getSnapTradeConnection(env, clerkUserId, { anyStatus = false } = {}) {
  const statusFilter = anyStatus ? '' : `AND status = 'active'`;
  const result = await neonFetch(env, `
    SELECT snaptrade_user_id, secret_ciphertext, secret_iv
    FROM public.portfolio_connections
    WHERE clerk_user_id = ${sqlVal(clerkUserId)} ${statusFilter}
  `);
  const row = result.rows?.[0];
  if (!row) return null;
  const userSecret = await decryptSecret(env.SNAPTRADE_ENCRYPTION_KEY, row.secret_ciphertext, row.secret_iv);
  return { snapTradeUserId: row.snaptrade_user_id, userSecret };
}

// (sortedStringify / the signature algorithm now live in
// worker/lib/snaptrade-sign.js — imported above — verified against
// SnapTrade's own documented test vector, see that file's test suite.)

async function signSnapTradeRequest(env, method, path, { query = {}, body = null } = {}) {
  const timestamp = Math.floor(Date.now() / 1000);
  const queryParams = new URLSearchParams({ ...query, clientId: env.SNAPTRADE_CLIENT_ID, timestamp: String(timestamp) });
  const queryString = queryParams.toString();

  const signature = await computeSignature(env.SNAPTRADE_CONSUMER_KEY, body, path, queryString);

  const url = `https://api.snaptrade.com${path}?${queryString}`;
  const resp = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'Signature': signature },
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!resp.ok) {
    throw new Error(`SnapTrade ${method} ${path} failed (${resp.status}): ${data.detail || data.raw || text}`);
  }
  return data;
}

async function handleSnapTradeConnect(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);
  if (!(await isProServerSide(env, clerkUserId))) {
    return corsResponse({ error: 'Portfolio linking is a Pro feature' }, 403, origin, env);
  }

  if (!env.SNAPTRADE_ENCRYPTION_KEY) {
    return corsResponse({ error: 'Portfolio linking is not configured on this Worker yet' }, 500, origin, env);
  }

  try {
    // Reuse an existing SnapTrade registration if this user already has one
    // (e.g. they disconnected and are reconnecting) — otherwise register a
    // new SnapTrade user via signSnapTradeRequest(...) against the Register
    // User endpoint, which returns a fresh userSecret. Encrypt it
    // immediately — it should never be held in a variable longer than
    // necessary before being encrypted and written to storage.
    const existing = await neonFetch(env, `
      SELECT snaptrade_user_id FROM public.portfolio_connections
      WHERE clerk_user_id = ${sqlVal(clerkUserId)}
    `);

    let snapTradeUserId, userSecret;
    if (existing.rows?.[0]) {
      snapTradeUserId = existing.rows[0].snaptrade_user_id;
      // Existing user — re-fetch their secret via getSnapTradeConnection
      // rather than re-registering, which would orphan the old connection.
      const conn = await getSnapTradeConnection(env, clerkUserId);
      userSecret = conn?.userSecret;
    } else {
      snapTradeUserId = clerkUserId; // reuse Clerk's own user id — not sensitive alone
      try {
        const registerResp = await signSnapTradeRequest(env, 'POST', '/api/v1/snapTrade/registerUser', {
          body: { userId: snapTradeUserId },
        });
        userSecret = registerResp.userSecret;
      } catch (registerErr) {
        // Self-healing recovery: if our local record was deleted (e.g. a
        // disconnect that didn't clean up SnapTrade's side, or manual DB
        // changes) but SnapTrade still has this userId registered, delete
        // the orphaned SnapTrade-side user and retry registration cleanly —
        // rather than leave the user permanently stuck on this error.
        if (/already exist/i.test(registerErr.message)) {
          await signSnapTradeRequest(env, 'DELETE', '/api/v1/snapTrade/deleteUser', {
            query: { userId: snapTradeUserId },
          }).catch(() => {}); // best-effort — proceed to retry regardless
          const retryResp = await signSnapTradeRequest(env, 'POST', '/api/v1/snapTrade/registerUser', {
            body: { userId: snapTradeUserId },
          });
          userSecret = retryResp.userSecret;
        } else {
          throw registerErr;
        }
      }
    }

    const { ciphertext, iv } = await encryptSecret(env.SNAPTRADE_ENCRYPTION_KEY, userSecret);

    console.log('[Worker] Inserting portfolio_connections for:', clerkUserId, 'snaptrade:', snapTradeUserId);
    const insertResult = await neonFetch(env, `
      INSERT INTO public.portfolio_connections
        (clerk_user_id, snaptrade_user_id, secret_ciphertext, secret_iv, connection_type, status, updated_at)
      VALUES (${sqlVal(clerkUserId)}, ${sqlVal(snapTradeUserId)}, ${sqlVal(ciphertext)}, ${sqlVal(iv)}, 'read', 'pending', now())
      ON CONFLICT (clerk_user_id) DO UPDATE SET
        snaptrade_user_id = EXCLUDED.snaptrade_user_id,
        secret_ciphertext = EXCLUDED.secret_ciphertext,
        secret_iv         = EXCLUDED.secret_iv,
        status             = 'pending',
        updated_at         = now()
    `);
    console.log('[Worker] INSERT result:', JSON.stringify(insertResult));

    // Verify the row is actually there
    const verifyResult = await neonFetch(env, `SELECT id, clerk_user_id, status FROM public.portfolio_connections WHERE clerk_user_id = ${sqlVal(clerkUserId)}`);
    console.log('[Worker] Verify row after INSERT:', JSON.stringify(verifyResult));

    // connectionType defaults to read-only on SnapTrade's side even if
    // omitted, per their docs — passed explicitly here anyway so the
    // intent is visible in the code, not just relying on their default.
    // customRedirect brings the user back to Settings afterward instead of
    // leaving them on SnapTrade's own generic confirmation page — built
    // from the request's own origin so this works correctly in both local
    // dev and production without hardcoding a domain.
    const portalResp = await signSnapTradeRequest(env, 'POST', '/api/v1/snapTrade/login', {
      body: {
        userId: snapTradeUserId,
        userSecret,
        connectionType: 'read',
        customRedirect: `${origin}/account?snaptrade=connected`,
      },
    });
    return corsResponse({ redirectURI: portalResp.redirectURI }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] SnapTrade connect failed:', e.message); // never log userSecret itself
    return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
  }
}

async function handleSnapTradeStatus(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);
  if (!(await isProServerSide(env, clerkUserId))) {
    return corsResponse({ error: 'Portfolio linking is a Pro feature' }, 403, origin, env);
  }

  try {
    const result = await neonFetch(env, `
      SELECT connection_type, status, broker, connected_at, last_synced_at
      FROM public.portfolio_connections_public
      WHERE clerk_user_id = ${sqlVal(clerkUserId)}
        AND status = 'active'
    `);
    return corsResponse({ connection: result.rows?.[0] || null }, 200, origin, env);
  } catch (e) {
    return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
  }
}

// Called by the client after returning from SnapTrade's redirect portal.
// Verifies the user actually completed authorization by checking SnapTrade's
// API for real brokerage accounts. Only flips status from 'pending' to
// 'active' if accounts exist — otherwise the user cancelled or failed auth,
// and the row stays 'pending' (invisible to /status).
async function handleSnapTradeConfirm(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  try {
    // Must look up ANY status — the row is 'pending' at this point, and the
    // whole purpose of this handler is to flip it to 'active'. The default
    // getSnapTradeConnection filters to 'active' only, which creates a
    // catch-22 where confirm can never find the row it's supposed to confirm.
    const conn = await getSnapTradeConnection(env, clerkUserId, { anyStatus: true });
    console.log('[Worker] confirm — connection lookup result:', conn ? 'found' : 'null', 'for user:', clerkUserId);
    if (!conn) return corsResponse({ confirmed: false, reason: 'no_connection' }, 200, origin, env);

    // Ask SnapTrade whether this user actually has any linked brokerage accounts.
    // If the user cancelled on SnapTrade's portal, this returns an empty array.
    const accounts = await signSnapTradeRequest(env, 'GET', '/api/v1/accounts', {
      query: { userId: conn.snapTradeUserId, userSecret: conn.userSecret },
    });

    const hasAccounts = Array.isArray(accounts) && accounts.length > 0;

    if (hasAccounts) {
      // User completed auth — activate the connection
      const broker = accounts[0]?.brokerage_authorization?.brokerage?.name || null;
      await neonFetch(env, `
        UPDATE public.portfolio_connections
        SET status = 'active',
            broker = ${sqlVal(broker)},
            connected_at = COALESCE(connected_at, now()),
            updated_at = now()
        WHERE clerk_user_id = ${sqlVal(clerkUserId)}
      `);
      // Fresh link, fresh 30-day clock (a relink keeps the old row's dates).
      await neonFetch(env, `UPDATE public.portfolio_connections SET last_seen_at = now() WHERE clerk_user_id = ${sqlVal(clerkUserId)}`)
        .catch(e => console.error('[Worker] last_seen_at on confirm failed:', e.message));
      return corsResponse({ confirmed: true, broker }, 200, origin, env);
    } else {
      // User cancelled — leave as pending (invisible to /status)
      return corsResponse({ confirmed: false, reason: 'no_accounts' }, 200, origin, env);
    }
  } catch (e) {
    console.error('[Worker] SnapTrade confirm failed:', e.message);
    return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
  }
}

async function handleSnapTradeDisconnect(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  try {
    // Root-cause fix: disconnect must clean up SnapTrade's side too, not
    // just the local row — otherwise a future Connect attempt tries to
    // register a "new" user with an ID SnapTrade still has on file, and
    // gets rejected. Best-effort: if this fails (e.g. already gone,
    // endpoint hiccup), still proceed to delete the local record — a
    // failed remote cleanup shouldn't trap the user unable to disconnect
    // at all, and the self-healing retry in handleSnapTradeConnect covers
    // the case where this step didn't fully succeed.
    // anyStatus: a half-finished link (still 'pending') is registered on
    // SnapTrade's side too and needs the same cleanup.
    const conn = await getSnapTradeConnection(env, clerkUserId, { anyStatus: true });
    if (conn) {
      await signSnapTradeRequest(env, 'DELETE', '/api/v1/snapTrade/deleteUser', {
        query: { userId: conn.snapTradeUserId },
      }).catch(e => console.error('[Worker] SnapTrade deleteUser failed (proceeding with local cleanup):', e.message));
    }

    // Full deletion, not a soft "disconnected" status flag — minimizing how
    // long a no-longer-wanted secret sits in storage at all, not just how
    // it's marked.
    await neonFetch(env, `
      DELETE FROM public.portfolio_connections WHERE clerk_user_id = ${sqlVal(clerkUserId)}
    `);
    return corsResponse({ ok: true }, 200, origin, env);
  } catch (e) {
    return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
  }
}

async function handleSnapTradePositions(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);
  if (!(await isProServerSide(env, clerkUserId))) {
    return corsResponse({ error: 'Portfolio linking is a Pro feature' }, 403, origin, env);
  }

  try {
    // The app calls this on every load for Pro users. Two things happen here:
    //  - last_seen_at is bumped (at most hourly). That's the activity signal
    //    the daily cleanup uses to unlink brokerages nobody has opened Seli
    //    with in 30 days. The digest batch job does NOT bump it.
    //  - If holdings were fetched in the last 8 hours, the cached tickers are
    //    returned instead of calling SnapTrade again (their limit is 4
    //    holdings calls per user per day; every page load used to be one).
    const cachedRow = await neonFetch(env, `
      SELECT last_synced_at, cached_tickers FROM public.portfolio_connections
       WHERE clerk_user_id = ${sqlVal(clerkUserId)} AND status = 'active'`).then(r => r.rows?.[0]);
    // Not linked is the normal case, not an error: answer 200 with nothing in
    // it so it doesn't show up as a failed request in the browser console.
    if (!cachedRow) return corsResponse({ linked: false, accounts: [] }, 200, origin, env);
    touchPortfolioSeen(env, clerkUserId);
    const age = cachedRow.last_synced_at ? Date.now() - new Date(cachedRow.last_synced_at).getTime() : Infinity;
    if (age < 8 * 3600 * 1000 && cachedRow.cached_tickers) {
      let cached = [];
      try { cached = JSON.parse(cachedRow.cached_tickers) || []; } catch { cached = []; }
      if (cached.length) {
        return corsResponse({ cached: true, accounts: [{ account: 'cached', positions: cached.map(t => ({ instrument: { symbol: t } })) }] }, 200, origin, env);
      }
    }

    const conn = await getSnapTradeConnection(env, clerkUserId);
    if (!conn) return corsResponse({ linked: false, accounts: [] }, 200, origin, env);

    // The old combined /holdings endpoint is deprecated — confirmed directly
    // from SnapTrade's own docs: it returns HTTP 410 Gone for any account
    // created after April 25, 2026, replaced by separate, finer-grained
    // endpoints. Using the unified positions endpoint (equities + options +
    // futures in one call) plus balances separately, per SnapTrade's own
    // "recommended endpoints to get started" guidance.
    const accounts = await signSnapTradeRequest(env, 'GET', '/api/v1/accounts', {
      query: { userId: conn.snapTradeUserId, userSecret: conn.userSecret },
    });

    const holdingsByAccount = await Promise.all(
      (accounts || []).map(async acct => {
        const [positions, balances] = await Promise.all([
          signSnapTradeRequest(env, 'GET', `/api/v1/accounts/${acct.id}/positions/all`, {
            query: { userId: conn.snapTradeUserId, userSecret: conn.userSecret },
          }),
          signSnapTradeRequest(env, 'GET', `/api/v1/accounts/${acct.id}/balances`, {
            query: { userId: conn.snapTradeUserId, userSecret: conn.userSecret },
          }),
        ]);
        return { account: acct.name || acct.id, positions, balances };
      })
    );

    const tickerSet = new Set();
    for (const h of holdingsByAccount) {
      const list = Array.isArray(h.positions) ? h.positions
        : (h.positions && typeof h.positions === 'object')
          ? (Array.isArray(h.positions.results) ? h.positions.results : Object.values(h.positions).filter(Array.isArray).flat())
          : [];
      for (const p of list) {
        const ticker = p.instrument?.symbol || p.instrument?.raw_symbol;
        if (ticker) tickerSet.add(ticker);
      }
    }

    await neonFetch(env, `
      UPDATE public.portfolio_connections
      SET last_synced_at = now(), cached_tickers = ${sqlVal(JSON.stringify([...tickerSet]))}
      WHERE clerk_user_id = ${sqlVal(clerkUserId)}
    `);

    return corsResponse({ accounts: holdingsByAccount }, 200, origin, env);
    // Note: conn.userSecret goes out of scope here regardless of outcome —
    // never stored, logged, or returned beyond this function.
  } catch (e) {
    console.error('[Worker] SnapTrade positions fetch failed:', e.message); // never logs conn.userSecret
    return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
  }
}

// ── Internal, server-to-server only. Never reachable from the browser or by
// a regular user's own session token — deliberately does NOT accept the
// Clerk-JWT path that every other endpoint allows, since this is the only
// endpoint in the file that returns MULTIPLE users' data in one response.
// Accepting a regular user's own valid token here would let any signed-in
// user pull every other Pro user's portfolio tickers. Requires the exact
// same X-API-Key mechanism used for the ingestion cron, re-checked
// explicitly here rather than trusting the top-level dispatch check (which
// accepts either mechanism, correctly, for every other route).
async function handlePortfolioTickersBatch(request, env, origin) {
  const apiKey = request.headers.get('X-API-Key') || '';
  const expected = env.WORKER_API_KEY || '';
  let diff = (!expected || apiKey.length !== expected.length) ? 1 : 0;
  for (let i = 0; i < Math.max(apiKey.length, expected.length); i++) {
    diff |= (apiKey.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
  }
  if (diff !== 0) return corsResponse({ error: 'Unauthorized' }, 401, origin, env);

  try {
    const rows = await neonFetch(env, `
      SELECT pc.clerk_user_id, pc.last_synced_at, pc.cached_tickers
      FROM public.portfolio_connections pc
      JOIN public.subscriptions s ON s.clerk_user_id = pc.clerk_user_id
      WHERE pc.status = 'active' AND s.status IN ('active','trialing')
    `);

    const result = {};
    // Sequential, not Promise.all — this is a batch cron job, not a
    // user-facing request someone is waiting on, so there's no reason to
    // burst every linked user's SnapTrade call simultaneously and risk
    // rate-limiting. One user's failure is caught and skipped rather than
    // failing the whole batch.
    for (const row of (rows.rows || [])) {
      const clerkUserId = row.clerk_user_id;
      try {
        // Cache check first — this is the actual fix for the polling
        // violation. SnapTrade's own pre-launch checklist caps holdings
        // calls at 4/user/day; this endpoint used to hit their live
        // positions endpoint on every ~15-minute ingest cycle, which
        // worked out to 20+ calls/day/user, five times over their limit.
        // An 8-hour freshness window caps THIS endpoint's own
        // contribution at 3 calls/day/user, leaving real margin — and
        // since the cache is shared with handleSnapTradePositions, a
        // user manually checking their own portfolio also refreshes it,
        // so the two paths draw from the same budget instead of each
        // separately hitting the ceiling.
        const cacheAge = row.last_synced_at ? (Date.now() - new Date(row.last_synced_at).getTime()) : Infinity;
        const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;
        if (cacheAge < EIGHT_HOURS_MS && row.cached_tickers) {
          const cached = JSON.parse(row.cached_tickers);
          if (cached.length > 0) result[clerkUserId] = cached;
          continue; // skip the live SnapTrade call entirely
        }

        const conn = await getSnapTradeConnection(env, clerkUserId);
        if (!conn) continue;
        const accounts = await signSnapTradeRequest(env, 'GET', '/api/v1/accounts', {
          query: { userId: conn.snapTradeUserId, userSecret: conn.userSecret },
        });
        const tickers = new Set();
        for (const acct of (accounts || [])) {
          const positions = await signSnapTradeRequest(env, 'GET', `/api/v1/accounts/${acct.id}/positions/all`, {
            query: { userId: conn.snapTradeUserId, userSecret: conn.userSecret },
          });
          const list = Array.isArray(positions) ? positions
            : (positions && typeof positions === 'object')
              ? (Array.isArray(positions.results) ? positions.results : Object.values(positions).filter(Array.isArray).flat())
              : [];
          for (const p of list) {
            const ticker = p.instrument?.symbol || p.instrument?.raw_symbol;
            if (ticker) tickers.add(ticker);
          }
        }
        if (tickers.size > 0) result[clerkUserId] = [...tickers];

        // Refresh the cache so the NEXT run (and any concurrent user page
        // view) can reuse this instead of hitting SnapTrade again.
        await neonFetch(env, `
          UPDATE public.portfolio_connections
          SET last_synced_at = now(), cached_tickers = ${sqlVal(JSON.stringify([...tickers]))}
          WHERE clerk_user_id = ${sqlVal(clerkUserId)}
        `).catch(e => console.error(`[Worker] Failed to cache tickers for ${clerkUserId} (non-fatal):`, e.message));
      } catch (e) {
        console.error(`[Worker] portfolio-tickers-batch: skipping ${clerkUserId} after error:`, e.message);
        // Continue to the next user rather than fail the whole batch over
        // one account's SnapTrade error.
      }
    }

    return corsResponse({ tickers_by_user: result }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] portfolio-tickers-batch failed:', e.message);
    return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
  }
}
// ── Genuinely public, no auth path at all — deliberately not built on the
// generic /query endpoint's auth-fallback behavior, since that fallback can
// send the server-to-server WORKER_API_KEY as a header from unauthenticated
// callers, and that key was specifically designed this session to never
// leave the server side. This route requires nothing, checks nothing, and
// returns exactly one non-sensitive number the landing page needs before
// anyone has signed in.
// The oldest-date query scans the whole filings table, and this endpoint is
// hit on every landing-page and onboarding visit with no sign-in. The answer
// changes about once a day, so keep it for 6 hours: in memory for this
// isolate, and in R2 so every isolate shares one copy. (Cloudflare's Cache
// API would be simpler but does nothing on a workers.dev address.)
const DATA_STATS_KEY = '_internal/data-stats.json';
const DATA_STATS_TTL_MS = 6 * 60 * 60 * 1000;
let dataStatsMemo = null; // { at, body }
async function handlePublicDataStats(request, env, origin) {
  const now = Date.now();
  if (dataStatsMemo && now - dataStatsMemo.at < DATA_STATS_TTL_MS) {
    return corsResponse(dataStatsMemo.body, 200, origin, env);
  }
  if (env.EXPORT_SNAPSHOTS) {
    try {
      const obj = await env.EXPORT_SNAPSHOTS.get(DATA_STATS_KEY);
      if (obj) {
        const saved = await obj.json();
        if (saved?.at && now - saved.at < DATA_STATS_TTL_MS && saved.body?.oldest_filing_date) {
          dataStatsMemo = saved;
          return corsResponse(saved.body, 200, origin, env);
        }
      }
    } catch { /* fall through and compute */ }
  }
  const body = await computePublicDataStats(env);
  if (body.oldest_filing_date) { // never keep a failed answer
    dataStatsMemo = { at: now, body };
    if (env.EXPORT_SNAPSHOTS) {
      try { await env.EXPORT_SNAPSHOTS.put(DATA_STATS_KEY, JSON.stringify(dataStatsMemo)); } catch {}
    }
  }
  return corsResponse(body, 200, origin, env);
}

async function computePublicDataStats(env) {
  try {
    const result = await neonFetch(env,
      // Same floor the Data page and stock pages use, so every "since YEAR"
      // in the app matches what Pro can actually open (a few rows with typo'd
      // dates from decades ago used to drag this back).
      `SELECT MIN(COALESCE(transaction_date, filing_date)) AS oldest FROM public.filings WHERE COALESCE(transaction_date, filing_date) >= DATE '2013-01-01'`
    );
    const oldest = result.rows?.[0]?.oldest || null;
    // Onboarding's welcome step reads these. Counts come from the search
    // index (tens of thousands of rows) and the planner's row estimate, not a
    // COUNT(*) over filings, so this stays fast for a public endpoint.
    let counts = {};
    try {
      const c = await neonFetch(env, `
        SELECT (SELECT reltuples::bigint FROM pg_class WHERE oid = 'public.filings'::regclass) AS total_filings,
               (SELECT COUNT(*) FROM public.search_entities WHERE kind = 'person') AS unique_insiders,
               (SELECT COUNT(*) FROM public.search_entities WHERE kind = 'stock') AS companies_covered`);
      const r = c.rows?.[0] || {};
      counts = { total_filings: Number(r.total_filings) || null, unique_insiders: Number(r.unique_insiders) || null, companies_covered: Number(r.companies_covered) || null };
    } catch { /* search_entities not built yet */ }
    return { oldest_filing_date: oldest, ...counts };
  } catch (e) {
    console.error('[Worker] handlePublicDataStats failed:', e.message);
    return { oldest_filing_date: null }; // degrade gracefully — the landing page has a hardcoded fallback for this (and a failure isn't cached)
  }
}

// Best-effort — SnapTrade's docs mention an account balance history
// endpoint by name (getAccountBalanceHistory) but I don't have its exact
// REST path confirmed the way the positions endpoint was (that one was
// directly named in their docs: /accounts/{accountId}/positions/all). This
// guesses at the path following their established convention. If wrong,
// this fails gracefully — the frontend shows "performance history will
// appear once available" rather than an error, so a wrong guess here
// degrades cleanly rather than breaking anything visible.
async function handleSnapTradePerformance(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);
  if (!(await isProServerSide(env, clerkUserId))) {
    return corsResponse({ error: 'Portfolio linking is a Pro feature' }, 403, origin, env);
  }

  try {
    const conn = await getSnapTradeConnection(env, clerkUserId);
    if (!conn) return corsResponse({ points: [] }, 200, origin, env);

    // Built on prices_history (real historical daily closes, already used
    // reliably elsewhere in the app) rather than SnapTrade's balance-history
    // endpoint, whose exact depth and reliability were never confirmed —
    // this fixed uncertain data with a solid foundation instead of adding
    // more range options on top of it. Trade-off, stated plainly: this
    // shows "if you'd held today's exact position the whole time," not a
    // true reconstruction of value changes as you actually bought/sold —
    // a reasonable, honest approximation, not a hidden simplification.
    const accounts = await signSnapTradeRequest(env, 'GET', '/api/v1/accounts', {
      query: { userId: conn.snapTradeUserId, userSecret: conn.userSecret },
    });

    const holdings = {}; // ticker -> total units held across all accounts
    for (const acct of (accounts || [])) {
      try {
        const positions = await signSnapTradeRequest(env, 'GET', `/api/v1/accounts/${acct.id}/positions/all`, {
          query: { userId: conn.snapTradeUserId, userSecret: conn.userSecret },
        });
        const list = Array.isArray(positions) ? positions
          : (positions && typeof positions === 'object')
            ? (Array.isArray(positions.results) ? positions.results : Object.values(positions).filter(Array.isArray).flat())
            : [];
        for (const p of list) {
          const ticker = p.instrument?.symbol || p.instrument?.raw_symbol;
          const units = parseFloat(p.units) || 0;
          if (!ticker || units === 0) continue;
          holdings[ticker] = (holdings[ticker] || 0) + units;
        }
      } catch { /* this account's positions unavailable — skip, don't fail the whole response */ }
    }

    const tickers = Object.keys(holdings);
    if (tickers.length === 0) return corsResponse({ points: [] }, 200, origin, env);

    const priceRows = await neonFetch(env, `
      SELECT ticker, date, close FROM public.prices_history
      WHERE ticker = ANY(ARRAY[${tickers.map(t => sqlVal(t)).join(',')}])
      ORDER BY ticker, date ASC
    `);

    // Assemble one combined portfolio-value series across all held tickers.
    // Tickers don't always have prices on identical dates, so each ticker
    // forward-fills its own last known price rather than requiring every
    // ticker to have data on every date — otherwise one gap anywhere would
    // silently drop that entire date from the whole portfolio series.
    const byTicker = {};
    for (const row of (priceRows.rows || [])) {
      (byTicker[row.ticker] ||= []).push({ date: row.date, close: parseFloat(row.close) });
    }
    const allDates = [...new Set((priceRows.rows || []).map(r => r.date))].sort();
    const lastKnown = {};
    const points = allDates.map(date => {
      let total = 0;
      for (const ticker of tickers) {
        const rows = byTicker[ticker] || [];
        const match = rows.find(r => r.date === date);
        if (match) lastKnown[ticker] = match.close;
        if (lastKnown[ticker] != null) total += lastKnown[ticker] * holdings[ticker];
      }
      return { date, value: Math.round(total * 100) / 100 };
    });

    return corsResponse({ points }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] Portfolio performance fetch failed:', e.message);
    return corsResponse({ points: [] }, 200, origin, env); // degrade gracefully, don't surface an error for a best-effort feature
  }
}



function getUserIdFromAuthHeader(request) {
  const authHeader = request.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  try {
    const token = authHeader.slice(7);
    const parts = token.split('.');
    const b64 = s => atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(b64(parts[1]));
    return payload.sub || null;
  } catch {
    return null;
  }
}

// Unlike getUserIdFromAuthHeader, this actually VERIFIES the JWT signature
// against CLERK_JWKS_URL before trusting the sub claim. Use this — not the
// plain decode above — anywhere identity feeds a security decision: billing
// creation, the free-tier date-floor check, anything that grants access or
// spends money. Fails CLOSED: no CLERK_JWKS_URL configured, or verification
// fails for any reason, returns null rather than trusting the client.
async function verifiedUserId(request, env) {
  if (!env.CLERK_JWKS_URL) return null;
  const authHeader = request.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  try {
    const payload = await verifyClerkJWT(authHeader.slice(7), env.CLERK_JWKS_URL);
    return payload.sub || null;
  } catch {
    return null;
  }
}

// (sqlVal now lives in worker/lib/sql.js — imported at the top of this file —
// so the exact escaping logic under test is the exact logic actually running.)

// How long a query may take before we give up. Without a limit, a slow or
// stuck Neon left visitors' requests hanging until their browser quit. Cron
// work (leaderboards, snapshots, view refreshes) is allowed much longer; see
// scheduled(), which sets NEON_TIMEOUT_MS on its copy of env.
const NEON_TIMEOUT_MS = 45_000;

async function neonFetch(env, query) {
  const connStr = env.NEON_CONNECTION_STRING;
  const u = new URL(connStr);
  const ms = Number(env.NEON_TIMEOUT_MS) || NEON_TIMEOUT_MS;
  let resp;
  try {
    resp = await fetch(`https://${u.hostname}/sql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': connStr },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(ms),
    });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new Error(`Neon query timed out after ${ms / 1000}s`);
    throw e;
  }
  const text = await resp.text();
  let result;
  try { result = JSON.parse(text); }
  catch { throw new Error(`Neon returned non-JSON response: ${text.slice(0, 200)}`); }
  // Neon's SQL-over-HTTP endpoint returns 200 even for a failed query, with
  // the error described in the body — a silent failure here previously let
  // a broken write (Neon) succeed alongside a correct one (Clerk metadata),
  // with nothing to ever catch the split. Throwing here means the caller's
  // try/catch surfaces it (webhook -> 500 -> Stripe retries; a route ->
  // a real error response instead of quietly pretending nothing happened.
  if (result.error) throw new Error(`Neon query failed: ${result.error}`);
  // Neon's SQL-over-HTTP can also return SQL errors as {message, code,
  // severity:'ERROR'} without a top-level 'error' key — catch those too,
  // otherwise a constraint violation or syntax error is silently swallowed
  // and the caller continues as if the write succeeded.
  if (result.severity === 'ERROR') throw new Error(`Neon query failed: ${result.message} [${result.code}]`);
  return result;
}

// Mirrors billing state into Clerk publicMetadata so the frontend can read
// isPro()/hasDataExport()-style checks instantly without an extra network
// round trip. Neon stays the source of truth — this is a read-optimization
// only. Clerk's metadata PATCH endpoint merges shallowly at the top level,
// so calling this with {plan} and later with {hasDataExport} won't clobber
// the other key.
async function syncClerkMetadata(env, clerkUserId, metadataPatch) {
  if (!env.CLERK_SECRET_KEY) return; // not fatal — Neon is still correct
  try {
    await fetch(`https://api.clerk.com/v1/users/${clerkUserId}/metadata`, {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${env.CLERK_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ public_metadata: metadataPatch }),
    });
  } catch (e) {
    console.error('[Worker] Clerk metadata sync failed:', e.message);
    // Don't fail the webhook over this — Neon already has the correct state.
  }
}

// Cancels every still-billing Stripe subscription for a user whose Clerk
// account was deleted. Looks at the subscription saved on their row plus
// anything else on their Stripe customer (an older duplicate would
// otherwise keep billing). Throws if Stripe can't be reached so the caller
// can ask Clerk to retry. A subscription that's already gone is fine.
async function cancelStripeForDeletedUser(env, clerkUserId) {
  if (!env.STRIPE_SECRET_KEY) return;
  const res = await neonFetch(env,
    `SELECT stripe_customer_id, stripe_subscription_id FROM public.subscriptions WHERE clerk_user_id = ${sqlVal(clerkUserId)}`);
  const row = res.rows?.[0];
  if (!row || (!row.stripe_customer_id && !row.stripe_subscription_id)) return;

  const Stripe = (await import('stripe')).default;
  const stripe = new Stripe(env.STRIPE_SECRET_KEY, {
    httpClient: Stripe.createFetchHttpClient(),
    timeout: 20000, // fail fast instead of hanging the request (Stripe's default is 80s)
    apiVersion: '2024-06-20',
  });

  const DONE = new Set(['canceled', 'incomplete_expired']);
  const ids = new Set();
  const seen = new Map();
  if (row.stripe_customer_id) {
    const list = await stripe.subscriptions.list({ customer: row.stripe_customer_id, status: 'all', limit: 100 });
    for (const s of list.data || []) {
      seen.set(s.id, s.status);
      if (!DONE.has(s.status)) ids.add(s.id);
    }
  }
  const saved = row.stripe_subscription_id;
  if (saved && !DONE.has(seen.get(saved))) ids.add(saved);
  for (const id of ids) {
    try {
      await stripe.subscriptions.cancel(id);
      console.log(`[Worker] user.deleted: canceled Stripe subscription ${id} for ${clerkUserId}`);
    } catch (e) {
      // Already canceled or never existed: nothing left to stop.
      if (e?.code === 'resource_missing' || /cancel(l)?ed subscription/i.test(e?.message || '')) continue;
      throw e;
    }
  }
}

// Two prices both grant Pro access: STRIPE_PRICE_PRO (the standard $11.99
// price) and STRIPE_PRICE_BETA (the $6.99 first-25-users price). They map
// to the same 'pro' plan — no separate feature tier, just different prices
// for the same access. Founder/family comped access is handled entirely
// outside Stripe (a manual row in public.subscriptions with no
// stripe_subscription_id), not a third $0 price — see the guard in
// handleCreateSubscription below for why that's still safe against a
// comped account accidentally paying anyway.
// "You're on Seli Pro": what turned on, a nudge to set up alerts, where
// billing lives. Once per subscription, recorded in email_log BEFORE sending
// so Stripe retrying the webhook can't send it twice. If email_log isn't
// there it sends nothing rather than risk repeats.
async function sendProWelcome(env, clerkUserId, sub, periodEnd) {
  if (!env.RESEND_API_KEY || !env.CLERK_SECRET_KEY) return;
  const claim = await neonFetch(env, `
    INSERT INTO public.email_log (clerk_user_id, kind, ref)
    SELECT ${sqlVal(clerkUserId)}, 'pro_welcome', ${sqlVal(sub.id)}
     WHERE NOT EXISTS (SELECT 1 FROM public.email_log
                        WHERE clerk_user_id = ${sqlVal(clerkUserId)} AND kind = 'pro_welcome' AND ref = ${sqlVal(sub.id)})
    RETURNING id`);
  const logId = claim.rows?.[0]?.id;
  if (!logId) return; // already sent for this subscription
  try {
    const r = await fetch(`https://api.clerk.com/v1/users/${clerkUserId}`, { headers: { 'Authorization': `Bearer ${env.CLERK_SECRET_KEY}` } });
    const u = await r.json();
    const email = u.email_addresses?.find(e => e.id === u.primary_email_address_id)?.email_address || u.email_addresses?.[0]?.email_address;
    if (!email) throw new Error('no email on the Clerk user');
    const price = sub.items?.data?.[0]?.price;
    const amount = price?.unit_amount != null ? `$${(price.unit_amount / 100).toFixed(2).replace(/\.00$/, '')}` : '$6.99';
    const per = price?.recurring?.interval === 'year' ? 'year' : 'month';
    const renews = periodEnd ? new Date(periodEnd * 1000).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'America/New_York' }) : null;
    const m = proWelcomeEmail({ firstName: (u.first_name || '').trim(), priceLabel: `${amount}/${per}`, renews,
      appUrl: env.APP_URL || 'https://seli.app', address: env.MAILING_ADDRESS || '' });
    const domain = (env.ALERTS_FROM_EMAIL || 'alerts@mail.seli.app').split('@')[1];
    await sendEmail(env, { to: email, subject: m.subject, html: m.html, tag: 'pro_welcome',
      fromName: 'Kevin at Seli', fromEmail: env.WELCOME_FROM_EMAIL || `kevin@${domain}`,
      replyTo: env.WELCOME_REPLY_TO || 'kevin@seli.app' });
  } catch (e) {
    await neonFetch(env, `DELETE FROM public.email_log WHERE id = ${Number(logId)}`).catch(() => {});
    throw e;
  }
}

// Whether the */4 cron should keep Neon awake right now (see scheduled()).
function shouldKeepWarm(env, now) {
  const mode = (env.KEEP_WARM || 'off').toLowerCase();
  if (mode === 'always') return true;
  if (mode !== 'market' && mode !== 'day') return false;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false,
  }).formatToParts(now).map(p => [p.type, p.value]));
  if (['Sat', 'Sun'].includes(parts.weekday)) return false;
  const t = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
  return mode === 'market' ? t >= 9 * 60 && t < 16 * 60 + 30 : t >= 7 * 60 && t < 21 * 60;
}

// Things people did that an email may follow up on (db/send_lifecycle.py).
// public.user_events comes from db/migrations/2026-10-23_annual_and_events.sql.
// Best-effort: same thing at most once a day per person, and a failure (no
// table yet) is ignored.
async function recordUserEvent(env, userId, kind, ref = null) {
  try {
    await neonFetch(env, `
      INSERT INTO public.user_events (clerk_user_id, kind, ref)
      SELECT ${sqlVal(userId)}, ${sqlVal(kind)}, ${sqlVal(ref)}
       WHERE NOT EXISTS (SELECT 1 FROM public.user_events
                          WHERE clerk_user_id = ${sqlVal(userId)} AND kind = ${sqlVal(kind)}
                            AND ref IS NOT DISTINCT FROM ${sqlVal(ref)} AND created_at > now() - interval '1 day')`);
  } catch (e) {
    console.warn('[Worker] user event not recorded (run the 2026-10-23 migration?):', e.message);
  }
}

function planFromPriceId(env, priceId) {
  const proPrices = [env.STRIPE_PRICE_PRO, env.STRIPE_PRICE_BETA, env.STRIPE_PRICE_PRO_ANNUAL].filter(Boolean);
  return proPrices.includes(priceId) ? 'pro' : 'free';
}

// Single definition of "this subscription currently grants Pro access" —
// every status check in this file should call this, not re-list
// 'active'/'trialing' inline. Four separate places used to each hardcode
// this comparison independently (isProServerSide, handleQuery's date-floor
// clamp, the webhook's isLiveNow, and the create-subscription duplicate
// guard) — all four happened to agree, right up until they didn't: that's
// exactly the shape of the past_due bug earlier, where Settings and the
// duplicate-guard silently disagreed about what "live" meant. One set,
// referenced everywhere, means a status added later (or a typo) can't
// quietly diverge between call sites again.
const LIVE_STATUSES = new Set(['active', 'trialing']);
function isLiveStatus(status) { return LIVE_STATUSES.has(status); }

// ── Stripe webhook ───────────────────────────────────────────────────────────
// Verifies Stripe's signature against the RAW body (never JSON.parse before
// verifying) and upserts subscription state. This is the ONLY writer of
// public.subscriptions — never trust plan/status from the client.
async function handleStripeWebhook(request, env) {
  const Stripe = (await import('stripe')).default;
  const stripe = new Stripe(env.STRIPE_SECRET_KEY, {
    httpClient: Stripe.createFetchHttpClient(),
    timeout: 20000, // fail fast instead of hanging the request (Stripe's default is 80s)
    apiVersion: '2024-06-20',
  });

  const sig = request.headers.get('Stripe-Signature') || '';
  const rawBody = await request.text(); // raw — must not be parsed before this

  let event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      rawBody, sig, env.STRIPE_WEBHOOK_SECRET,
      undefined, Stripe.createSubtleCryptoProvider()
    );
  } catch (e) {
    console.error('[Worker] Stripe signature verification failed:', e.message);
    return new Response(JSON.stringify({ error: 'Invalid signature' }), { status: 400 });
  }

  try {
    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        // Stripe doesn't deliver events in order, and retries can show up
        // late. The payload is a snapshot from when the event was created,
        // so a delayed "updated: active" arriving after "deleted" used to put
        // a canceled user back on Pro. Read the subscription's state as it
        // is right now and write that instead. If Stripe can't be reached,
        // throw: the 500 makes Stripe retry later.
        let sub = event.data.object;
        try {
          sub = await stripe.subscriptions.retrieve(sub.id);
        } catch (e) {
          if (e?.code !== 'resource_missing') throw e;
          // Gone from Stripe entirely: treat it as canceled.
          sub = { ...sub, status: 'canceled' };
        }
        const priceId = sub.items?.data?.[0]?.price?.id;
        // current_period_end/start were removed from the top-level Subscription
        // object in Stripe's Basil API version (2025-03-31) and moved to the
        // subscription's line items. This account's webhook endpoint is on a
        // version past that change, so sub.current_period_end is undefined —
        // reading it directly here was producing `to_timestamp(undefined)`,
        // invalid SQL that Neon rejected. neonFetch() now throws on that
        // instead of swallowing it, but the real fix is reading the right field.
        // The webhook payload uses the endpoint's (newer) API version, while
        // the retrieve above uses this client's pinned 2024-06-20 version,
        // which still has the field at the top level. Accept either.
        const periodEnd = sub.items?.data?.[0]?.current_period_end || sub.current_period_end || null;
        const clerkUserId = sub.metadata?.clerk_user_id;
        if (!clerkUserId) break; // shouldn't happen — we always set this on creation

        // Only 'active'/'trialing' actually grants Pro. Every other status —
        // 'incomplete' (checkout started but never paid), 'past_due' (card
        // failing on renewal), 'unpaid', 'incomplete_expired', 'canceled' —
        // means no access right now.
        const isLiveNow = isLiveStatus(sub.status);

        // ── Stale-subscription guard ──
        // A user can have multiple Stripe subscriptions (e.g. a failed first
        // attempt that later expires, plus a successful second attempt). Events
        // from the dead subscription arrive out-of-order and must NOT overwrite
        // the live subscription's row. Skip the update if:
        //   1. This event is for a non-live subscription
        //   2. Neon already has a row for this user
        //   3. That row points to a DIFFERENT subscription that IS live
        // This now applies to "deleted" too: an old subscription's deleted
        // event used to wipe out a newer live subscription's row.
        if (!isLiveNow) {
          const existing = await neonFetch(env,
            `SELECT stripe_subscription_id, status FROM public.subscriptions WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
          );
          const existingRow = existing.rows?.[0];
          if (existingRow && existingRow.stripe_subscription_id !== sub.id && isLiveStatus(existingRow.status)) {
            console.log('[Worker] Skipping stale subscription event:', sub.id, '(current active:', existingRow.stripe_subscription_id, ')');
            break;
          }
          // No row at all: the account was deleted (its subscription gets
          // canceled on the way out) or never got as far as checkout. There's
          // no access to take away, and writing a row would bring back a
          // user who no longer exists.
          if (!existingRow) {
            console.log('[Worker] Ignoring non-live subscription event with no matching user row:', sub.id);
            break;
          }
        }

        let plan;
        let wasPro = false;   // for the "You're on Pro" email: only on the change to Pro
        if (!isLiveNow) {
          plan = 'free';
        } else {
          // Live right now — but don't blindly re-derive plan from the
          // *current* STRIPE_PRICE_PRO/STRIPE_PRICE_BETA secrets on every
          // single event. That was the actual bug: a subscription created
          // under an old price kept firing routine 'updated' events (a
          // renewal, a cancel_at_period_end toggle, anything), and each one
          // re-checked the price against whatever the secrets happen to be
          // *today* — so rotating a price ID retroactively downgraded an
          // already-active paying subscriber to 'free' the moment any
          // unrelated event fired for them, with no actual change to what
          // they were paying for. Only derive fresh from the price mapping
          // when they aren't already locked in as pro — i.e. the moment
          // they're actually gaining access for the first time (or coming
          // back as a genuinely new subscription after a prior one ended).
          // Once locked in, only a real cancellation moves them off it,
          // never a later price-secret rotation.
          const existing = await neonFetch(env,
            `SELECT plan FROM public.subscriptions WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
          );
          wasPro = existing.rows?.[0]?.plan === 'pro';
          plan = wasPro ? 'pro' : planFromPriceId(env, priceId);
        }

        await neonFetch(env, `
          INSERT INTO public.subscriptions
            (clerk_user_id, stripe_customer_id, stripe_subscription_id, plan, status,
             current_period_end, cancel_at_period_end, updated_at)
          VALUES (${sqlVal(clerkUserId)}, ${sqlVal(sub.customer)}, ${sqlVal(sub.id)},
                  ${sqlVal(plan)}, ${sqlVal(sub.status)},
                  ${periodEnd ? `to_timestamp(${periodEnd})` : 'NULL'}, ${sqlVal(sub.cancel_at_period_end)}, now())
          ON CONFLICT (clerk_user_id) DO UPDATE SET
            stripe_customer_id     = EXCLUDED.stripe_customer_id,
            stripe_subscription_id = EXCLUDED.stripe_subscription_id,
            plan                   = EXCLUDED.plan,
            status                 = EXCLUDED.status,
            current_period_end     = EXCLUDED.current_period_end,
            cancel_at_period_end    = EXCLUDED.cancel_at_period_end,
            updated_at              = now()
        `);

        await syncClerkMetadata(env, clerkUserId, { plan });

        // Monthly or yearly, for Settings > Billing and the weekly numbers.
        // Separate and best-effort: the column comes from
        // db/migrations/2026-10-23_annual_and_events.sql, and a missing
        // column must never fail the webhook (Stripe would keep retrying).
        const interval = sub.items?.data?.[0]?.price?.recurring?.interval || null;
        if (interval) {
          await neonFetch(env,
            `UPDATE public.subscriptions SET price_interval = ${sqlVal(interval)} WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
          ).catch(e => console.warn('[Worker] price_interval not saved (run the 2026-10-23 migration):', e.message));
        }

        // Just became Pro (a new subscription, or back after one ended):
        // the welcome email and auto-enable instant alerts. Never fails the webhook.
        if (isLiveNow && plan === 'pro' && !wasPro) {
          await sendProWelcome(env, clerkUserId, sub, periodEnd)
            .catch(e => console.error('[Worker] Pro welcome email failed (non-fatal):', e.message));
          // Turn on instant watchlist alerts so Pro users get value immediately
          // without having to find the setting themselves. They can turn it off
          // in settings any time.
          await neonFetch(env,
            `UPDATE public.user_preferences SET instant_watchlist_ticker = TRUE, updated_at = now() WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
          ).catch(e => console.warn('[Worker] Auto-enable instant alerts failed (non-fatal):', e.message));
        }

        // ── Auto-disconnect SnapTrade when a user actually loses Pro ──
        // SnapTrade bills $2/mo per connected user regardless of whether they
        // use it. Disconnect only when plan flips to 'free' (subscription
        // deleted or status goes non-live) — NOT on cancel_at_period_end,
        // because the user paid for the full period and deserves portfolio
        // access until it actually expires. They can reconnect if they
        // resubscribe later.
        if (plan === 'free') {
          try {
            const conn = await getSnapTradeConnection(env, clerkUserId, { anyStatus: true });
            if (conn) {
              console.log('[Worker] Auto-disconnecting SnapTrade for downgraded user:', clerkUserId);
              await signSnapTradeRequest(env, 'DELETE', '/api/v1/snapTrade/deleteUser', {
                query: { userId: conn.snapTradeUserId },
              }).catch(e => console.error('[Worker] SnapTrade auto-deleteUser failed (non-fatal):', e.message));
              await neonFetch(env, `DELETE FROM public.portfolio_connections WHERE clerk_user_id = ${sqlVal(clerkUserId)}`);
            }
          } catch (e) {
            console.error('[Worker] SnapTrade auto-disconnect failed (non-fatal — user already downgraded):', e.message);
          }
        }
        break;
      }
      case 'payment_intent.succeeded': {
        const pi = event.data.object;
        if (pi.metadata?.product !== 'data_export') break; // not ours to handle
        const clerkUserId = pi.metadata?.clerk_user_id;
        if (!clerkUserId) break;

        const purchaseDate = new Date().toISOString().split('T')[0];
        await neonFetch(env, `
          INSERT INTO public.data_purchases
            (clerk_user_id, stripe_payment_intent_id, amount_cents, purchased_at)
          VALUES (${sqlVal(clerkUserId)}, ${sqlVal(pi.id)}, ${pi.amount}, now())
          ON CONFLICT (stripe_payment_intent_id) DO NOTHING
        `);
        await syncClerkMetadata(env, clerkUserId, { hasDataExport: true });

        // Send purchase confirmation email
        if (env.RESEND_API_KEY && env.CLERK_SECRET_KEY) {
          try {
            const clerkResp = await fetch(`https://api.clerk.com/v1/users/${clerkUserId}`, {
              headers: { 'Authorization': `Bearer ${env.CLERK_SECRET_KEY}` },
            });
            const clerkUser = await clerkResp.json();
            const userEmail = clerkUser.email_addresses?.[0]?.email_address;
            if (userEmail) {
              const m = dataExportEmail({ orderId: pi.id, email: userEmail, through: purchaseDate, address: env.MAILING_ADDRESS || '' });
              await sendEmail(env, { to: userEmail, subject: m.subject, html: m.html, tag: 'data_export' });
            }
          } catch (e) {
            console.error('[Worker] Data export confirmation email failed:', e.message);
          }
        }
        break;
      }
      case 'charge.refunded':
      case 'charge.dispute.created': {
        // Someone got their money back (refund) or is trying to (dispute) —
        // either way, don't let them keep permanent access to the thing they
        // paid for. Dispute objects carry .payment_intent directly too.
        const obj = event.data.object;
        const paymentIntentId = obj.payment_intent;
        if (!paymentIntentId) break;

        const deleted = await neonFetch(env, `
          DELETE FROM public.data_purchases
          WHERE stripe_payment_intent_id = ${sqlVal(paymentIntentId)}
          RETURNING clerk_user_id
        `);
        const clerkUserId = deleted.rows?.[0]?.clerk_user_id;
        if (clerkUserId) {
          // Only clear the metadata flag if they have no OTHER purchases —
          // this is a repeatable product, so a refund on one purchase
          // shouldn't revoke access earned by a separate, legitimate one.
          const remaining = await neonFetch(env,
            `SELECT EXISTS (SELECT 1 FROM public.data_purchases WHERE clerk_user_id = ${sqlVal(clerkUserId)})`
          );
          if (!remaining.rows?.[0]?.exists) {
            await syncClerkMetadata(env, clerkUserId, { hasDataExport: false });
          }
        }
        break;
      }
      case 'charge.dispute.closed': {
        const dispute = event.data.object;
        if (dispute.status !== 'won') break; // 'lost' = stays revoked, matches a refund

        const paymentIntentId = dispute.payment_intent;
        if (!paymentIntentId) break;

        // The row was deleted when the dispute opened, so pull the original
        // clerk_user_id/amount back from Stripe rather than our own DB —
        // we no longer have a local record of it.
        const StripeD = (await import('stripe')).default;
        const stripeD = new StripeD(env.STRIPE_SECRET_KEY, { httpClient: StripeD.createFetchHttpClient(), apiVersion: '2024-06-20' });
        try {
          const pi = await stripeD.paymentIntents.retrieve(paymentIntentId);
          const clerkUserId = pi.metadata?.clerk_user_id;
          if (!clerkUserId || pi.metadata?.product !== 'data_export') break;

          await neonFetch(env, `
            INSERT INTO public.data_purchases
              (clerk_user_id, stripe_payment_intent_id, amount_cents, purchased_at)
            VALUES (${sqlVal(clerkUserId)}, ${sqlVal(pi.id)}, ${pi.amount}, now())
            ON CONFLICT (stripe_payment_intent_id) DO NOTHING
          `);
          await syncClerkMetadata(env, clerkUserId, { hasDataExport: true });
        } catch (e) {
          console.error('[Worker] Failed to restore access after won dispute:', e.message);
        }
        break;
      }
      case 'invoice.payment_failed': {
        // Stripe will retry automatically per its own retry schedule and fire
        // customer.subscription.updated (status -> past_due) separately —
        // nothing to write here, but useful to log for now.
        console.warn('[Worker] Payment failed for invoice', event.data.object.id);
        break;
      }
      default:
        break; // ignore event types we don't act on
    }
  } catch (e) {
    console.error('[Worker] Webhook handler error:', e.message);
    // Return 500 so Stripe retries — we want it to keep trying on our bugs,
    // not silently drop the event.
    return new Response(JSON.stringify({ error: 'Webhook processing failed' }), { status: 500 });
  }

  return new Response(JSON.stringify({ received: true }), { status: 200 });
}

// ── Clerk webhook — cascading delete on user.deleted ────────────────────────
// Clerk's own account UI (via UserButton -> Manage Account) already lets a
// signed-in user delete their auth account by default. That only removes
// the Clerk identity, though — it does nothing to this app's own Neon rows
// (subscription, preferences, watchlist, portfolio connections), which
// would otherwise sit orphaned forever under a clerk_user_id that no
// longer resolves to anyone. This is the missing other half: listen for
// Clerk's user.deleted event and actually delete the corresponding rows.
//
// Clerk delivers webhooks via Svix, using Svix's own signing scheme, not a
// bespoke one — verified here against Svix's own published test vector
// (secret whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw, a fixed svix-id/timestamp/
// payload, and their documented expected signature) before ever wiring
// this into a real request, since getting webhook verification wrong
// either rejects every legitimate call or accepts forged ones — both bad
// in different directions, so this isn't a place to guess.

async function handleClerkWebhook(request, env) {
  const rawBody = await request.text(); // raw — must not be parsed before verification
  const verified = await verifyClerkWebhook(rawBody, request.headers, env.CLERK_WEBHOOK_SECRET || '');
  if (!verified) {
    console.error('[Worker] Clerk webhook signature verification failed');
    return new Response(JSON.stringify({ error: 'Invalid signature' }), { status: 400 });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch (e) {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400 });
  }

  // user.created / user.updated: make sure every account has a
  // user_preferences row with a real email. Before this, only Pro users who
  // saved Settings had a row, so free users were invisible to every email
  // script. Requires subscribing the Clerk webhook endpoint to user.created
  // and user.updated in the Clerk dashboard (it's currently user.deleted only).
  if (event.type === 'user.created' || event.type === 'user.updated') {
    const d = event.data || {};
    const uid = d.id;
    if (!uid || !/^user_[A-Za-z0-9]+$/.test(uid)) {
      return new Response(JSON.stringify({ error: 'Malformed user id' }), { status: 400 });
    }
    const email = d.email_addresses?.find(e => e.id === d.primary_email_address_id)?.email_address
               || d.email_addresses?.[0]?.email_address || null;
    if (!email) return new Response(JSON.stringify({ received: true, skipped: 'no email' }), { status: 200 });
    const firstName = (d.first_name || '').trim().slice(0, 60) || null;
    try {
      if (event.type === 'user.created') {
        const createdMs = Number(d.created_at);
        await ensurePrefsRow(env, uid, email, firstName, Number.isFinite(createdMs) ? createdMs : Date.now());
      } else {
        await neonFetch(env, `
          UPDATE public.user_preferences
             SET email = ${sqlVal(email)}, first_name = COALESCE(${sqlVal(firstName)}, first_name), updated_at = now()
           WHERE clerk_user_id = ${sqlVal(uid)}
        `);
      }
      return new Response(JSON.stringify({ received: true }), { status: 200 });
    } catch (e) {
      console.error(`[Worker] Clerk ${event.type} prefs upsert failed:`, e.message);
      return new Response(JSON.stringify({ error: 'Webhook processing failed' }), { status: 500 });
    }
  }

  if (event.type !== 'user.deleted') {
    // Only user.created/updated (above) and user.deleted (below) do
    // anything. Every other Clerk event is acknowledged with 200 so Clerk
    // doesn't retry something we're not handling anyway.
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  }

  const clerkUserId = event.data?.id;
  if (!clerkUserId) {
    console.error('[Worker] user.deleted event missing data.id:', rawBody.slice(0, 200));
    return new Response(JSON.stringify({ error: 'Missing user id' }), { status: 400 });
  }
  // Strict format check before this ever touches a SQL string — neonFetch
  // takes a raw query, not a parameterized one (confirmed by reading its
  // actual signature rather than assuming $1-style placeholders were
  // supported, which they aren't). Signature verification above already
  // confirms this payload genuinely came from Clerk, but that doesn't by
  // itself guarantee data.id is a well-formed value safe to interpolate —
  // this regex is what actually makes that safe, matching Clerk's real
  // user id format (e.g. user_2abC123XYZ).
  if (!/^user_[A-Za-z0-9]+$/.test(clerkUserId)) {
    console.error('[Worker] user.deleted event had a malformed data.id, refusing to touch the database:', clerkUserId);
    return new Response(JSON.stringify({ error: 'Malformed user id' }), { status: 400 });
  }

  // Stop billing first. Deleting the account used to remove our
  // subscriptions row but leave the Stripe subscription running, so a
  // deleted user kept getting charged and we lost the ID needed to find it.
  // If Stripe can't be reached, return 500 so Clerk retries the webhook
  // instead of deleting the row that points at the subscription.
  try {
    await cancelStripeForDeletedUser(env, clerkUserId);
  } catch (e) {
    console.error('[Worker] user.deleted: could not cancel Stripe subscription, will retry:', e.message);
    return new Response(JSON.stringify({ error: 'Stripe cancel failed' }), { status: 500 });
  }

  try {
    // Every user-scoped table, confirmed against the real schema earlier
    // this project — deliberately explicit, one statement per table,
    // rather than a clever generic loop, so it's obvious at a glance
    // exactly what does and doesn't get deleted here.
    await neonFetch(env, `DELETE FROM public.cancellation_feedback WHERE clerk_user_id = ${sqlVal(clerkUserId)}`);
    await neonFetch(env, `DELETE FROM public.data_purchases WHERE clerk_user_id = ${sqlVal(clerkUserId)}`);
    // Deleting only our row left the user registered (and billed) at
    // SnapTrade forever. Remove them there first; best-effort.
    try {
      const conn = await getSnapTradeConnection(env, clerkUserId, { anyStatus: true });
      if (conn) await signSnapTradeRequest(env, 'DELETE', '/api/v1/snapTrade/deleteUser', { query: { userId: conn.snapTradeUserId } });
    } catch (e) {
      console.error('[Worker] SnapTrade deleteUser on account deletion failed (non-fatal):', e.message);
    }
    await neonFetch(env, `DELETE FROM public.portfolio_connections WHERE clerk_user_id = ${sqlVal(clerkUserId)}`);
    await neonFetch(env, `DELETE FROM public.subscriptions WHERE clerk_user_id = ${sqlVal(clerkUserId)}`);
    await neonFetch(env, `DELETE FROM public.user_preferences WHERE clerk_user_id = ${sqlVal(clerkUserId)}`);
    await neonFetch(env, `DELETE FROM public.user_watchlist WHERE clerk_user_id = ${sqlVal(clerkUserId)}`);
    // Email history and behavior events (newer tables): best-effort, so a
    // table that doesn't exist yet can't block the rest of the deletion.
    for (const t of ['email_log', 'user_events']) {
      await neonFetch(env, `DELETE FROM public.${t} WHERE clerk_user_id = ${sqlVal(clerkUserId)}`)
        .catch(e => console.warn(`[Worker] ${t} cleanup on account deletion skipped:`, e.message));
    }
    console.log(`[Worker] Cascaded delete for clerk_user_id ${clerkUserId} following Clerk user.deleted`);
    return new Response(JSON.stringify({ received: true }), { status: 200 });
  } catch (e) {
    console.error('[Worker] Clerk webhook cascade delete failed:', e.message);
    // 500, not 200 — a real failure here should make Clerk retry the
    // webhook rather than silently treat an incomplete deletion as done.
    return new Response(JSON.stringify({ error: 'Webhook processing failed' }), { status: 500 });
  }
}

// ── Create subscription (Stripe Elements flow) ──────────────────────────────
// Frontend calls this to start checkout, then uses the returned client_secret
// with stripe.confirmPayment() via the PaymentElement.
async function handleCreateSubscription(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  // Beta period: every public signup through this endpoint gets the $6.99
  // beta price, not the standard $11.99 PRO price — matches the landing
  // page's "Beta pricing — locked in forever" offer. Beta is indefinite;
  // when you're ready to end it, swap STRIPE_PRICE_PRO to the $13.99
  // Price ID and flip BETA_ACTIVE in app.jsx.
  // Founder/family comped access doesn't go through this endpoint at all —
  // it's a manually-inserted public.subscriptions row with plan:'pro',
  // status:'active', and no stripe_subscription_id, set up directly rather
  // than through any price/checkout. The guard below still protects those
  // accounts from accidentally paying anyway (see the comment there).
  // Annual Pro ($69/year) when the page asks for it and the yearly price is
  // set up (STRIPE_PRICE_PRO_ANNUAL); otherwise monthly, as before.
  let wantsAnnual = false;
  try { wantsAnnual = (await request.clone().json())?.interval === 'year'; } catch { /* no body: monthly */ }
  if (wantsAnnual && !env.STRIPE_PRICE_PRO_ANNUAL) {
    return corsResponse({ error: "Yearly billing isn't available yet. Pick monthly, or try again soon." }, 400, origin, env);
  }
  const priceId = wantsAnnual ? env.STRIPE_PRICE_PRO_ANNUAL : env.STRIPE_PRICE_BETA;

  // Email comes from Clerk server-side, never from the request body. The
  // client used to be trusted here (`const { email } = body`) — not a
  // billing-fraud vector since payment still has to clear, but nothing
  // stopped someone from pointing their own Stripe receipts and any future
  // customer-facing emails at an arbitrary inbox that isn't even theirs.
  // Same fetch pattern as handleFeedback below.
  let email = null;
  if (env.CLERK_SECRET_KEY) {
    try {
      const r = await fetch(`https://api.clerk.com/v1/users/${clerkUserId}`, {
        headers: { 'Authorization': `Bearer ${env.CLERK_SECRET_KEY}` },
      });
      const u = await r.json();
      const primaryId = u.primary_email_address_id;
      email = u.email_addresses?.find(e => e.id === primaryId)?.email_address
           || u.email_addresses?.[0]?.email_address || null;
    } catch (e) {
      console.error('[Worker] Failed to fetch email for create-subscription (non-fatal — Stripe customer just won\'t have one set):', e.message);
    }
  }

  const Stripe = (await import('stripe')).default;
  const stripe = new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient(),
    timeout: 20000, apiVersion: '2024-06-20' }); // fail fast instead of hanging (Stripe's default is 80s)

  // Optional promotion code from the client — resolved server-side to a
  // coupon ID so the client never sees or controls the discount directly.
  let promoCodeId = null;
  try {
    const body = await request.clone().json();
    if (body.promotionCode && typeof body.promotionCode === 'string') {
      const codes = await stripe.promotionCodes.list({
        code: body.promotionCode.trim(),
        active: true,
        limit: 1,
      });
      if (codes.data.length) {
        promoCodeId = codes.data[0].id;
      }
    }
  } catch {}

  // Atomically claim a short-lived lock on this user's row before doing
  // anything else below. The old check-then-create pattern — SELECT the
  // existing row, decide, then separately INSERT/create — has a real gap
  // between the read and the write. Two requests close together (a fast
  // double-click, a client retry, someone scripting parallel calls with a
  // valid token) could both pass the "no existing live subscription" check
  // before either write landed, reproducing the exact double-subscription
  // bug this whole guard exists to prevent — just triggered by concurrency
  // instead of cancel-then-resubscribe-same-day.
  //
  // This UPSERT is a single atomic statement: Postgres serializes any two
  // concurrent writers targeting the same row, so only one request can ever
  // successfully claim the lock (the WHERE clause only matches an unlocked
  // or expired-lock row) — the loser gets zero rows back from RETURNING and
  // is rejected outright rather than proceeding. No cross-request session
  // or advisory lock needed; Neon's HTTP driver has no persistent session
  // to hold one anyway, but a single statement doesn't need one.
  // Needs, once: ALTER TABLE public.subscriptions
  //   ADD COLUMN IF NOT EXISTS checkout_lock_until TIMESTAMPTZ;
  let row;
  try {
    const claim = await neonFetch(env, `
      INSERT INTO public.subscriptions (clerk_user_id, plan, status, checkout_lock_until, updated_at)
      VALUES (${sqlVal(clerkUserId)}, 'free', 'none', now() + interval '2 minutes', now())
      ON CONFLICT (clerk_user_id) DO UPDATE SET
        checkout_lock_until = now() + interval '2 minutes',
        updated_at = now()
      WHERE public.subscriptions.checkout_lock_until IS NULL
         OR public.subscriptions.checkout_lock_until < now()
      RETURNING stripe_customer_id, stripe_subscription_id, plan, status, cancel_at_period_end
    `);
    row = claim.rows?.[0];
  } catch (e) {
    console.error('[Worker] checkout lock claim failed:', e.message);
    return corsResponse({ error: 'Could not start checkout — try again in a moment.' }, 500, origin, env);
  }
  if (!row) {
    return corsResponse({ error: 'A checkout is already in progress for this account — give it a moment and try again.' }, 409, origin, env);
  }

  try {
    // Pull the full row, not just stripe_customer_id — this was the actual
    // bug. A subscription cancelled via /billing/cancel is set to
    // cancel_at_period_end:true but stays status:'active' in Stripe (and
    // in this table) right up until the period actually ends. Hitting this
    // endpoint again during that window — cancel, then resubscribe same
    // day — used to sail straight past that and create a genuinely second
    // Stripe subscription, so the customer ended up on two, both billing.
    // It's worse than a one-time double charge, too: subscriptions is keyed
    // `ON CONFLICT (clerk_user_id) DO UPDATE`, one row per user, so the new
    // subscription's webhook overwrote this row and the first subscription's
    // ID was gone from our DB — Settings > Billing (and this endpoint) had
    // no way to ever see or cancel it again, so it would've kept billing
    // every period indefinitely with nothing showing it existed.
    let customerId = row?.stripe_customer_id;

    // A card that's failing on renewal (status:'past_due') is its own case,
    // not a duplicate-subscription case — Stripe is actively retrying the
    // existing invoice, so creating a second subscription here would mean
    // paying for two once the card issue resolves, but "reactivate" doesn't
    // help either (it only flips cancel_at_period_end, it doesn't fix a bad
    // card). This used to fall into the same bucket as a genuine duplicate
    // below, which was the actual bug reported: Settings > Billing computes
    // Pro-or-not as `plan==='pro' && (status==='active'||status==='trialing')`
    // — past_due isn't in that list, so it correctly shows Free — while this
    // endpoint's LIVE_STATUSES set *did* include past_due, so it blocked
    // upgrading with "you already have one." Two different definitions of
    // "live" that could disagree, landing someone on Free with no way back.
    if (row?.status === 'past_due') {
      return corsResponse({
        error: 'past_due',
        message: "Your last payment didn't go through. Use the \"update your payment method\" link in Stripe's email to keep Pro, or email admin@seli.app and we'll sort it out.",
      }, 409, origin, env);
    }

    // Everything else Stripe still considers live must be reactivated or
    // rejected here — never silently duplicated by falling through to
    // creation below. Deliberately the exact same active/trialing check
    // Settings > Billing uses for isProPlan, so the two can't disagree.
    // Checking row.status alone (not requiring a real stripe_subscription_id)
    // is what also covers comped founder/family rows — those are manually
    // inserted with status:'active' and no stripe_subscription_id at all,
    // since there's no real Stripe subscription behind them. Without this,
    // a comped account could still click Upgrade and end up paying for a
    // subscription they already have for free.
    if (isLiveStatus(row?.status)) {
      if (row.stripe_subscription_id && row.cancel_at_period_end) {
        // Same Stripe call handleReactivateSubscription makes — resumes the
        // existing subscription on its current cycle. No new charge; the
        // webhook's customer.subscription.updated handler syncs status/plan
        // from this same change, so nothing further to write here.
        await stripe.subscriptions.update(row.stripe_subscription_id, { cancel_at_period_end: false });
        return corsResponse({ reactivated: true }, 200, origin, env);
      }
      // Fully active, not scheduled to cancel (or comped, with nothing to
      // reactivate) — they're already Pro.
      return corsResponse({ error: 'You already have an active Pro subscription.' }, 409, origin, env);
    }

    if (!customerId) {
      const customer = await stripe.customers.create({
        email,
        metadata: { clerk_user_id: clerkUserId },
      });
      customerId = customer.id;
      // Persist this immediately rather than waiting for the subscription
      // webhook to write it as part of its own full upsert. Without this,
      // any failure between here and a successful stripe.subscriptions.create()
      // below (a network blip, a Stripe-side error) leaves stripe_customer_id
      // still null on the row — so the next attempt finds nothing to reuse
      // and creates yet another orphaned customer, repeating indefinitely.
      // This was very likely the real driver behind the 27 duplicate Stripe
      // customers seen earlier for one account.
      await neonFetch(env,
        `UPDATE public.subscriptions SET stripe_customer_id = ${sqlVal(customerId)}, updated_at = now() WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
      ).catch(e => console.error('[Worker] Failed to persist stripe_customer_id early (non-fatal — webhook still sets it on subscription success):', e.message));
    } else {
      // Verify the stored customer still exists in Stripe — a stale ID
      // (deleted from dashboard, test→live mismatch) causes "No such
      // customer" on subscription creation. Recreate and persist if gone.
      try {
        const cust = await stripe.customers.retrieve(customerId);
        if (cust.deleted) throw { statusCode: 404 };
      } catch (e) {
        if (e.statusCode === 404 || (e.message && e.message.includes('No such customer'))) {
          console.warn(`[Worker] Stale stripe_customer_id ${customerId} for ${clerkUserId} — recreating`);
          const customer = await stripe.customers.create({
            email,
            metadata: { clerk_user_id: clerkUserId },
          });
          customerId = customer.id;
          await neonFetch(env,
            `UPDATE public.subscriptions SET stripe_customer_id = ${sqlVal(customerId)}, updated_at = now() WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
          ).catch(e => console.error('[Worker] Failed to persist recreated stripe_customer_id:', e.message));
        } else {
          throw e;
        }
      }
    }

    const subscription = await stripe.subscriptions.create({
      customer: customerId,
      items: [{ price: priceId }],
      payment_behavior: 'default_incomplete',
      payment_settings: {
        save_default_payment_method: 'on_subscription',
        payment_method_types: ['card'],
      },
      expand: ['latest_invoice.payment_intent'],
      metadata: { clerk_user_id: clerkUserId },
      // Apply promotion code if the client sent a valid one
      ...(promoCodeId ? { promotion_code: promoCodeId } : {}),
    });

    const clientSecret = subscription.latest_invoice.payment_intent.client_secret;
    return corsResponse({ clientSecret, subscriptionId: subscription.id }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] create-subscription failed:', e.message);
    return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
  } finally {
    // Always release, win or lose — a real completion doesn't need to wait
    // out the full 2-minute expiry, and an error shouldn't lock someone out
    // of retrying immediately. The expiry above is just the backstop for
    // if this Worker instance dies mid-request without reaching here.
    await neonFetch(env,
      `UPDATE public.subscriptions SET checkout_lock_until = NULL WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
    ).catch(e => console.error('[Worker] Failed to release checkout lock (non-fatal — expires in 2m regardless):', e.message));
  }
}

// ── Create one-time data purchase ($39.99, not a subscription) ─────────────
// Repeatable — a user can buy this more than once. Uses a PaymentIntent,
// not a Subscription; the frontend uses the same PaymentElement UI either
// way, it just confirms a one-time payment instead of a recurring one.
async function handleCreateDataPurchase(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  const Stripe = (await import('stripe')).default;
  const stripe = new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient(),
    timeout: 20000, apiVersion: '2024-06-20' }); // fail fast instead of hanging (Stripe's default is 80s)

  try {
    const existing = await neonFetch(env,
      `SELECT stripe_customer_id FROM public.subscriptions WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
    );
    let customerId = existing.rows?.[0]?.stripe_customer_id;

    let body = {};
    try { body = await request.json(); } catch {}

    // Verify the stored customer still exists in Stripe — a stale ID
    // (deleted from Stripe dashboard, or left over from test→live switch)
    // causes "No such customer" on every subsequent API call. Recreate
    // if missing rather than surfacing a raw Stripe error.
    if (customerId) {
      try {
        const cust = await stripe.customers.retrieve(customerId);
        if (cust.deleted) customerId = null;
      } catch (e) {
        if (e.statusCode === 404 || (e.message && e.message.includes('No such customer'))) {
          console.warn(`[Worker] Stale stripe_customer_id ${customerId} for ${clerkUserId} — will recreate`);
          customerId = null;
        } else {
          throw e; // real Stripe error, not a stale ID
        }
      }
    }

    if (!customerId) {
      const customer = await stripe.customers.create({
        email: body.email,
        metadata: { clerk_user_id: clerkUserId },
      });
      customerId = customer.id;
      // Persist the new customer ID so future calls don't recreate
      await neonFetch(env,
        `INSERT INTO public.subscriptions (clerk_user_id, stripe_customer_id, updated_at)
         VALUES (${sqlVal(clerkUserId)}, ${sqlVal(customerId)}, now())
         ON CONFLICT (clerk_user_id) DO UPDATE SET stripe_customer_id = ${sqlVal(customerId)}, updated_at = now()`
      ).catch(e => console.error('[Worker] Failed to persist stripe_customer_id for data purchase (non-fatal):', e.message));
    }

    // Resolve optional promotion code to a discount amount
    let finalAmount = 3999; // $39.99 in cents
    if (body.promotionCode && typeof body.promotionCode === 'string') {
      try {
        const codes = await stripe.promotionCodes.list({
          code: body.promotionCode.trim(),
          active: true,
          limit: 1,
        });
        if (codes.data.length) {
          const coupon = codes.data[0].coupon;
          if (coupon.percent_off) {
            finalAmount = Math.round(finalAmount * (1 - coupon.percent_off / 100));
          } else if (coupon.amount_off) {
            finalAmount = Math.max(0, finalAmount - coupon.amount_off);
          }
        }
      } catch (e) {
        console.warn('[Worker] Promo code lookup failed (non-fatal):', e.message);
      }
    }

    const paymentIntent = await stripe.paymentIntents.create({
      amount: finalAmount,
      currency: 'usd',
      customer: customerId,
      payment_method_types: ['card'],
      metadata: { clerk_user_id: clerkUserId, product: 'data_export' },
    });

    return corsResponse({ clientSecret: paymentIntent.client_secret }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] create-data-purchase failed:', e.message);
    return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
  }
}

// ── Cancel subscription ──────────────────────────────────────────────────────
// Cancels at period end (not immediately) — user keeps access through what
// they already paid for. The webhook updates our DB when Stripe confirms it.
async function handleCancelSubscription(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  let body = {};
  try { body = await request.json(); } catch {} // feedback is optional — missing/invalid body is fine

  const Stripe = (await import('stripe')).default;
  const stripe = new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient(),
    timeout: 20000, apiVersion: '2024-06-20' }); // fail fast instead of hanging (Stripe's default is 80s)

  try {
    const row = await neonFetch(env,
      `SELECT stripe_subscription_id FROM public.subscriptions WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
    );
    const subId = row.rows?.[0]?.stripe_subscription_id;
    if (!subId) return corsResponse({ error: 'No active subscription' }, 404, origin, env);

    await stripe.subscriptions.update(subId, { cancel_at_period_end: true });

    // Feedback is best-effort — never let a logging failure block the actual
    // cancellation, which is the part the user is actually waiting on.
    if (body.feedback && typeof body.feedback === 'string' && body.feedback.trim()) {
      try {
        await neonFetch(env, `
          INSERT INTO public.cancellation_feedback (clerk_user_id, feedback)
          VALUES (${sqlVal(clerkUserId)}, ${sqlVal(body.feedback.trim().slice(0, 2000))})
        `);
      } catch (e) {
        console.error('[Worker] Failed to store cancellation feedback (non-fatal):', e.message);
      }
    }

    return corsResponse({ ok: true }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] cancel-subscription failed:', e.message);
    return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
  }
}

// ── Reactivate a subscription that's set to cancel at period end ───────────
// Only works before the period actually ends — Stripe just flips
// cancel_at_period_end back off. The webhook's customer.subscription.updated
// handler already updates Neon/Clerk from this same change, so no separate
// write is needed here beyond the Stripe API call itself.
async function handleReactivateSubscription(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  const Stripe = (await import('stripe')).default;
  const stripe = new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient(),
    timeout: 20000, apiVersion: '2024-06-20' }); // fail fast instead of hanging (Stripe's default is 80s)

  try {
    const row = await neonFetch(env,
      `SELECT stripe_subscription_id FROM public.subscriptions WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
    );
    const subId = row.rows?.[0]?.stripe_subscription_id;
    if (!subId) return corsResponse({ error: 'No subscription found' }, 404, origin, env);

    await stripe.subscriptions.update(subId, { cancel_at_period_end: false });
    return corsResponse({ ok: true }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] reactivate-subscription failed:', e.message);
    return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
  }
}

// ── Billing status (for the Billing settings tab) ───────────────────────────
async function handleBillingStatus(request, env, origin) {
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);

  try {
    const subResult = await neonFetch(env,
      `SELECT plan, status, current_period_end, cancel_at_period_end,
              (stripe_subscription_id IS NOT NULL) AS has_billing, price_interval
       FROM public.subscriptions WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
    ).catch(() => neonFetch(env,
      // price_interval arrives with db/migrations/2026-10-23_annual_and_events.sql
      `SELECT plan, status, current_period_end, cancel_at_period_end,
              (stripe_subscription_id IS NOT NULL) AS has_billing, NULL AS price_interval
       FROM public.subscriptions WHERE clerk_user_id = ${sqlVal(clerkUserId)}`
    ));
    const subRow = subResult.rows?.[0];

    const purchaseResult = await neonFetch(env,
      `SELECT stripe_payment_intent_id, amount_cents, purchased_at, downloaded_at
       FROM public.data_purchases
       WHERE clerk_user_id = ${sqlVal(clerkUserId)}
       ORDER BY purchased_at DESC`
    );
    const dataExports = purchaseResult.rows || [];
    const hasDataExport = dataExports.length > 0;

    if (!subRow) {
      return corsResponse({ plan: 'free', status: 'inactive', hasDataExport, dataExports, annualAvailable: !!env.STRIPE_PRICE_PRO_ANNUAL }, 200, origin, env);
    }
    const { plan, status, current_period_end, cancel_at_period_end, has_billing, price_interval } = subRow;
    return corsResponse({ plan, status, current_period_end, cancel_at_period_end, hasBilling: !!has_billing,
      interval: price_interval || (plan === 'pro' ? 'month' : null), hasDataExport, dataExports,
      annualAvailable: !!env.STRIPE_PRICE_PRO_ANNUAL }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] billing-status failed:', e.message);
    return corsResponse({ error: 'Something went wrong — please try again' }, 500, origin, env);
  }
}

// ── Stripe customer portal ──────────────────────────────────────────────────
// Receipts and invoices, and updating the card on file, on Stripe's own
// hosted page. Canceling stays in Settings > Billing (it asks why, and the
// cancel emails key off it), so turn "cancel subscriptions" and "switch
// plans" off in Stripe's portal settings (Settings > Billing > Customer portal).
// Returns { url }; the page sends the browser there and Stripe sends it back
// to /account#billing.
async function handleBillingPortal(request, env, origin) {
  if (request.method !== 'POST') return corsResponse({ error: 'Method not allowed' }, 405, origin, env);
  const clerkUserId = await verifiedUserId(request, env);
  if (!clerkUserId) return corsResponse({ error: 'Authentication required' }, 401, origin, env);
  try {
    const row = await neonFetch(env,
      `SELECT stripe_customer_id FROM public.subscriptions WHERE clerk_user_id = ${sqlVal(clerkUserId)}`);
    const customer = row.rows?.[0]?.stripe_customer_id;
    if (!customer) return corsResponse({ error: 'No billing history yet.' }, 404, origin, env);
    const Stripe = (await import('stripe')).default;
    const stripe = new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient(),
      timeout: 20000, apiVersion: '2024-06-20' }); // fail fast instead of hanging (Stripe's default is 80s)
    const back = (isAllowedOrigin(origin) ? origin : 'https://seli.app') + '/account#billing';
    const session = await stripe.billingPortal.sessions.create({ customer, return_url: back });
    return corsResponse({ url: session.url }, 200, origin, env);
  } catch (e) {
    console.error('[Worker] billing-portal failed:', e.message);
    const notSetUp = /configuration|portal/i.test(e.message || '');
    return corsResponse({ error: notSetUp
      ? "Billing history isn't available yet. Email admin@seli.app and we'll send your receipts."
      : 'Something went wrong. Please try again.' }, 500, origin, env);
  }
}

// Plain Uint8Array concat (Buffer only exists with the nodejs_compat flag).
function concatBytes(a, b) { const out = new Uint8Array(a.length + b.length); out.set(a, 0); out.set(b, a.length); return out; }

function corsHeaders(origin, env) {
  const isProd = !!(env.NEON_API_KEY || env.NEON_CONNECTION_STRING);
  const allowed = (!isProd || isAllowedOrigin(origin)) ? origin : '';
  // Unknown origins get the canonical origin back (so the browser blocks the
  // read) instead of '*', which allowed any site to read responses.
  return {
    'Access-Control-Allow-Origin':  allowed || 'https://seli.app',
    'Vary':                         'Origin',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-API-Key, Authorization',
    'Access-Control-Max-Age':       '86400',
  };
}

function corsResponse(body, status, origin, env) {
  return new Response(
    body !== null ? JSON.stringify(body) : null,
    { status, headers: { ...corsHeaders(origin, env), 'Content-Type': 'application/json' } }
  );
}

// ── Clerk JWT verification ────────────────────────────────────────────────────
// Verifies a Clerk-issued JWT against the JWKS endpoint.
// Called only when CLERK_JWKS_URL secret is set.
// Every authenticated request used to verify the token twice (the auth gate
// and verifiedUserId), and each time fetched the JWKS and re-imported the key.
// These module-level caches live as long as the Worker isolate:
//   - JWKS for 1 hour (refetched early if a token arrives with an unknown kid)
//   - imported CryptoKeys by kid
//   - verified payloads by token until the token's own expiry (Clerk session
//     tokens live ~60s), so the second check in the same request is free
let _jwks = { at: 0, keys: null };
const _cryptoKeys = new Map();
const _verified = new Map();

async function getJwk(jwksUrl, kid) {
  const fresh = _jwks.keys && Date.now() - _jwks.at < 3600_000;
  let jwk = fresh ? _jwks.keys.find(k => k.kid === kid) : null;
  if (!jwk) {
    const resp = await fetch(jwksUrl, { cf: { cacheTtl: 3600, cacheEverything: true } });
    const { keys } = await resp.json();
    _jwks = { at: Date.now(), keys: keys || [] };
    jwk = _jwks.keys.find(k => k.kid === kid);
  }
  return jwk;
}

async function verifyClerkJWT(token, jwksUrl) {
  const now = Date.now() / 1000;
  const hit = _verified.get(token);
  if (hit && hit.exp > now) return hit;

  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Invalid JWT format');

  const b64 = s => atob(s.replace(/-/g,'+').replace(/_/g,'/'));
  const header  = JSON.parse(b64(parts[0]));
  const payload = JSON.parse(b64(parts[1]));

  if (header.alg !== 'RS256') throw new Error('Unexpected JWT algorithm');
  // Expiry and not-before, with 5s of clock-skew allowance.
  if (!payload.exp || now > payload.exp + 5) throw new Error('JWT expired');
  if (payload.nbf && now < payload.nbf - 5) throw new Error('JWT not yet valid');
  // Clerk sets azp to the origin the token was minted for. Reject tokens
  // minted for some other site that happens to share this Clerk instance.
  if (payload.azp && !isAllowedOrigin(payload.azp)) throw new Error('JWT issued for another origin');

  const jwk = await getJwk(jwksUrl, header.kid);
  if (!jwk) throw new Error('No matching key');

  let cryptoKey = _cryptoKeys.get(header.kid);
  if (!cryptoKey) {
    cryptoKey = await crypto.subtle.importKey(
      'jwk', jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false, ['verify']
    );
    _cryptoKeys.set(header.kid, cryptoKey);
  }
  const sigBytes  = Uint8Array.from(b64(parts[2]), c => c.charCodeAt(0));
  const dataBytes = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const valid     = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, sigBytes, dataBytes);
  if (!valid) throw new Error('Invalid signature');

  if (_verified.size > 2000) { for (const [k, v] of _verified) if (v.exp <= now) _verified.delete(k); if (_verified.size > 2000) _verified.clear(); }
  _verified.set(token, payload);
  return payload;
}
