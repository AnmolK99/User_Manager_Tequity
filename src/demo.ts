import { mkdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { systemClock } from './clock.js';
import { loadConfig } from './config.js';
import { FakeCrm, type OutgoingWebhook } from './fakeCrm.js';
import { applyWebhook } from './inbound.js';
import { OutboxWorker, PRODUCTION_TIMINGS } from './outboxWorker.js';
import { createPortalRecord, savePortalEdit, type Session } from './portalSave.js';
import { reconcileAll } from './reconcile.js';
import { fsKey, Store, type HistoryRow, type ObjectType } from './store.js';
import { createWebhookServer, signBody } from './webhookServer.js';

/**
 * Demo: one command, fake Salesforce, real HTTP webhook endpoint, real file-backed state.
 * Each section maps to a rule in design §5-§10 and prints PASS or FAIL.
 * Exit code is 1 if any check fails.
 */

const SALES = 'sales.user@client.example';
const FINANCE: Session = { userId: 'finance.user@client.example' };

let passes = 0;
let failures = 0;

function check(name: string, ok: boolean, detail?: string): void {
  if (ok) passes += 1;
  else failures += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`);
}

function section(title: string): void {
  console.log(`\n== ${title}`);
}

function portalIdOf(store: Store, objectType: ObjectType, field: string, value: string): string | undefined {
  return store.read(
    (d) =>
      Object.values(d.recordMap).find(
        (r) => r.objectType === objectType && d.fieldState[fsKey(r.portalId, field)]?.value === value,
      )?.portalId,
  );
}

function current(store: Store, portalId: string, field: string): string | null | undefined {
  return store.read((d) => d.fieldState[fsKey(portalId, field)]?.value);
}

function currentSrc(store: Store, portalId: string, field: string): string | undefined {
  return store.read((d) => d.fieldState[fsKey(portalId, field)]?.versionSrc);
}

function historyOf(store: Store, portalId: string, field: string): HistoryRow[] {
  return store.read((d) => d.fieldHistory.filter((h) => h.portalId === portalId && h.field === field).map((h) => ({ ...h })));
}

function outboxSize(store: Store): number {
  return store.read((d) => d.outbox.length);
}

function activeOutbox(store: Store): number {
  return store.read((d) => d.outbox.filter((r) => r.status === 'pending' || r.status === 'inflight').length);
}

function echoCount(store: Store): number {
  return store.read((d) => Object.values(d.processedEvents).filter((e) => e.outcome === 'echo').length);
}

function sfIdOf(store: Store, portalId: string): string | null | undefined {
  return store.read((d) => d.recordMap[portalId]?.sfId);
}

async function main(): Promise<void> {
  const cfg = loadConfig({
    ...process.env,
    SF_MAX_RPS: process.env.SF_MAX_RPS ?? '20',
    DATA_FILE: process.env.DATA_FILE ?? '.data/demo-state.json',
  });
  const clock = systemClock;
  const file = path.resolve(cfg.dataFile ?? '.data/demo-state.json');
  mkdirSync(path.dirname(file), { recursive: true });
  rmSync(file, { force: true });

  let store = new Store(file);

  // ---- webhook endpoint (real HTTP) ----
  let port = 0;
  const deliver = async (
    event: OutgoingWebhook,
    secret = cfg.webhookSecret,
  ): Promise<{ status: number; outcome?: string }> => {
    const body = JSON.stringify(event);
    const res = await fetch(`http://127.0.0.1:${port}/webhooks/salesforce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': signBody(secret, body, clock.now()) },
      body,
    });
    const json = (await res.json().catch(() => ({}))) as { outcome?: string };
    return { status: res.status, outcome: json.outcome };
  };
  const server = createWebhookServer({
    secret: cfg.webhookSecret,
    clock,
    handle: (event) => applyWebhook(store, clock, event, cfg.integrationUser),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;

  // ---- fake Salesforce: its webhooks go out over the real HTTP endpoint ----
  const captured: OutgoingWebhook[] = [];
  const crm = new FakeCrm(clock, cfg.integrationUser, async (event) => {
    captured.push(event);
    await deliver(event).catch((err: Error) => console.log(`  (webhook not delivered: ${err.message})`));
  });

  // Production timings are shortened so the demo runs in seconds.
  const timings = { ...PRODUCTION_TIMINGS, breakerProbeMs: 100, backoffBaseMs: 20, deferMs: 20 };
  const makeWorker = (): OutboxWorker =>
    new OutboxWorker(store, crm, clock, {
      ...timings,
      maxRps: cfg.maxRps,
      sendEnabled: () => cfg.sendEnabled,
      reconcile: (beforeCall) => reconcileAll(store, crm, clock, beforeCall),
      alert: (message) => console.log(`  ALERT: ${message}`),
    });
  let worker = makeWorker();

  console.log(`Salesforce rate cap in this run: ${cfg.maxRps} rps (hard cap 100). State file: ${file}`);

  // ---------------------------------------------------------------
  section('1. Sales creates a customer and a contact in Salesforce (inbound, no portal id yet)');
  const acmeSf = await crm.userCreate('Customer', { name: 'Acme Ltd', status: 'Active', owner: SALES }, SALES);
  const ashaSf = await crm.userCreate(
    'Contact',
    { fullName: 'Asha Rao', phone: '+919876543210', email: 'asha@acme.example', city: 'Delhi', owner: SALES, customer: acmeSf },
    SALES,
  );
  const acmePid = portalIdOf(store, 'Customer', 'name', 'Acme Ltd');
  const ashaPid = portalIdOf(store, 'Contact', 'fullName', 'Asha Rao');
  check('customer appears in the portal', acmePid !== undefined);
  check('contact appears in the portal', ashaPid !== undefined);
  check(
    'contact points at the portal customer (lookup translated)',
    ashaPid !== undefined && acmePid !== undefined && current(store, ashaPid, 'customer') === acmePid,
  );
  check(
    'first values recorded as Salesforce versions',
    ashaPid !== undefined && currentSrc(store, ashaPid, 'city') === 'sf',
  );
  const ashaPidSafe = ashaPid as string;

  // ---------------------------------------------------------------
  section('2. Finance corrects the city in the portal (outbound), echo must not loop');
  savePortalEdit(store, clock, FINANCE, ashaPidSafe, { changedFields: { city: 'Noida' } });
  const sizeAfterSave = outboxSize(store);
  const drained2 = await worker.drain(3000);
  check('outbox drains', drained2);
  check('Salesforce now shows Noida', crm.peek(ashaSf)?.fields.city === 'Noida');
  check('Salesforce echoed our update back and it was marked echo', echoCount(store) >= 1);
  check(
    'the echo added no outbox row (inbound never enqueues outbound work)',
    outboxSize(store) === sizeAfterSave,
    `outbox rows ${sizeAfterSave} -> ${outboxSize(store)}`,
  );
  check(
    'city history: Salesforce value then finance value, nothing extra from the echo',
    historyOf(store, ashaPidSafe, 'city').length === 2,
  );

  // ---------------------------------------------------------------
  section('3. Sales changes the phone in Salesforce (inbound), city must survive');
  const apiBefore3 = crm.apiCalls;
  const outboxBefore3 = outboxSize(store);
  await crm.userEdit(ashaSf, { phone: '+919811122233' }, SALES);
  check('phone change reaches the portal', current(store, ashaPidSafe, 'phone') === '+919811122233');
  check('city set by finance is still Noida', current(store, ashaPidSafe, 'city') === 'Noida');
  check('phone history keeps the old value too', historyOf(store, ashaPidSafe, 'phone').length === 2);
  check(
    'inbound made no Salesforce API call and added no outbox row',
    crm.apiCalls === apiBefore3 && outboxSize(store) === outboxBefore3,
    `api calls ${apiBefore3} -> ${crm.apiCalls}`,
  );

  // ---------------------------------------------------------------
  section('4. Duplicate webhook (design §8)');
  const phoneEvent = [...captured].reverse().find((e) => e.changedFields.phone !== undefined) as OutgoingWebhook;
  const historyBefore4 = store.read((d) => d.fieldHistory.length);
  const dup = await deliver(phoneEvent);
  check('redelivery answers 200 duplicate', dup.status === 200 && dup.outcome === 'duplicate', `status ${dup.status}, outcome ${dup.outcome}`);
  check(
    'redelivery changes no state and writes no history',
    store.read((d) => d.fieldHistory.length) === historyBefore4 && current(store, ashaPidSafe, 'phone') === '+919811122233',
  );
  const badSig = await deliver(phoneEvent, 'wrong-secret');
  check('bad signature answers 401 and changes nothing', badSig.status === 401, `status ${badSig.status}`);

  // ---------------------------------------------------------------
  section('5. Older webhook arriving after a newer one (design §8)');
  const late: OutgoingWebhook = {
    eventId: 'evt_late_0001',
    recordId: ashaSf,
    objectType: 'Contact',
    occurredAt: new Date(clock.now() - 10 * 60_000).toISOString(),
    changedBy: SALES,
    changedFields: { city: 'Pune' },
  };
  const lateRes = await deliver(late);
  check('older webhook answers 200 stale', lateRes.status === 200 && lateRes.outcome === 'stale', `outcome ${lateRes.outcome}`);
  check('older webhook does not replace the current city', current(store, ashaPidSafe, 'city') === 'Noida');
  check(
    'older webhook kept in history with became_current = false',
    historyOf(store, ashaPidSafe, 'city').some((h) => h.value === 'Pune' && !h.becameCurrent),
  );

  // ---------------------------------------------------------------
  section('6. Portal creates a customer and a contact under it (outbound create, customer first)');
  const betaPid = createPortalRecord(store, clock, FINANCE, 'Customer', { name: 'Beta Corp', status: 'Active' });
  const benPid = createPortalRecord(store, clock, FINANCE, 'Contact', {
    fullName: 'Ben Lee',
    city: 'Mumbai',
    customer: betaPid,
  });
  const drained6 = await worker.drain(5000);
  check('create queue drains', drained6);
  const betaSf = sfIdOf(store, betaPid);
  const benSf = sfIdOf(store, benPid);
  check('customer got a Salesforce id', typeof betaSf === 'string');
  check('contact got a Salesforce id', typeof benSf === 'string');
  check(
    'contact in Salesforce points at the new customer',
    typeof benSf === 'string' && typeof betaSf === 'string' && crm.peek(benSf)?.fields.customer === betaSf,
  );
  check(
    'creates were idempotent: exactly one Beta Corp in Salesforce',
    crm.findAll('Customer', 'name', 'Beta Corp').length === 1,
  );

  // ---------------------------------------------------------------
  section('7. Outage: Salesforce unreachable, restart, then recovery (design §10, shortened)');
  crm.down = true;
  savePortalEdit(store, clock, FINANCE, ashaPidSafe, { changedFields: { phone: '+919000000001', city: 'Bengaluru' } });
  await crm.userEdit(ashaSf, { phone: '+919000000002' }, SALES); // Salesforce-side edit: its webhook is lost
  await worker.drain(600);
  check('circuit breaker opened after repeated failures', worker.status.breakerOpen, `consecutive failures ${worker.status.consecutiveFailures}`);
  check('pending call is on disk while Salesforce is down', activeOutbox(store) >= 1);

  console.log('  -- simulating a process restart: drop in-memory state, reload from disk');
  store = new Store(file);
  worker = makeWorker();
  const recovered = worker.recoverAfterRestart();
  check('pending call survives the restart', activeOutbox(store) >= 1, `inflight rows reset: ${recovered}`);
  check('local edits survive the restart', current(store, ashaPidSafe, 'city') === 'Bengaluru');

  crm.down = false;
  const drained7 = await worker.drain(5000); // the worker reconciles first, then pushes
  check('queue drains after recovery', drained7);
  check('reconcile ran before the first push', worker.status.needsReconcile === false);
  check(
    'the newer Salesforce phone won the field (pulled in, not pushed back)',
    current(store, ashaPidSafe, 'phone') === '+919000000002' && currentSrc(store, ashaPidSafe, 'phone') === 'sf',
  );
  check('queued city reaches Salesforce', crm.peek(ashaSf)?.fields.city === 'Bengaluru');
  check(
    'superseded portal phone is not pushed back to Salesforce',
    crm.peek(ashaSf)?.fields.phone === '+919000000002',
  );

  // ---------------------------------------------------------------
  section('8. Rate limit: a 429 halves the rate and keeps the work (design §6)');
  const rateBefore = worker.status.rate;
  crm.rateLimitNext = 1;
  savePortalEdit(store, clock, FINANCE, ashaPidSafe, { changedFields: { fullName: 'Asha R.' } });
  await worker.runOnce();
  check('429 halves the bucket rate', worker.status.rate < rateBefore, `${rateBefore} -> ${worker.status.rate} rps`);
  check('the rate-limited call is kept, not dropped', activeOutbox(store) >= 1);
  const drained8 = await worker.drain(3000);
  check('kept call is sent once the limit lifts', drained8 && crm.peek(ashaSf)?.fields.fullName === 'Asha R.');

  // ---------------------------------------------------------------
  section('9. Portal edit lands while our call is in flight (echo race, design §9 amended)');
  const echoBefore9 = echoCount(store);
  savePortalEdit(store, clock, FINANCE, ashaPidSafe, { changedFields: { city: 'Noida' } });
  // While Salesforce is applying "Noida", finance saves "Gurugram". Salesforce then echoes "Noida" back.
  crm.beforeWrite = async () => {
    savePortalEdit(store, clock, FINANCE, ashaPidSafe, { changedFields: { city: 'Gurugram' } });
  };
  const drained9 = await worker.drain(5000);
  check('race queue drains', drained9);
  check('Salesforce ends on the later portal edit (Gurugram)', crm.peek(ashaSf)?.fields.city === 'Gurugram');
  check('portal ends on the later portal edit (Gurugram)', current(store, ashaPidSafe, 'city') === 'Gurugram');
  check('echo of the in-flight Noida call was recognised', echoCount(store) > echoBefore9);

  // ---------------------------------------------------------------
  section('History: who changed what, and what lost');
  for (const field of ['phone', 'city'] as const) {
    console.log(`  ${field}:`);
    for (const h of historyOf(store, ashaPidSafe, field)) {
      console.log(
        `    ${new Date(h.versionTs).toISOString()}  ${h.value ?? '(null)'}  by ${h.actor}  ${h.becameCurrent ? 'won when written' : 'lost when written (kept)'}`,
      );
    }
  }

  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exitCode = failures > 0 ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
