import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test, type TestContext } from "node:test";
import { CwsAgentBridge, WsClient } from "@openmaxai/openmax-agent-sdk";
import { agentId, orgId, ownerId, startOwnerFixture } from "./fixtures/owner-loopback.mjs";

const timerKey = Symbol.for("openmax.new-member-test-delay");
Object.assign(globalThis, { [timerKey]: (_ms: number, value: undefined, options: { signal?: AbortSignal }) => delay(1, value, options) });
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "openclaw/plugin-sdk/core") {
      return { url: "data:text/javascript,export const emptyPluginConfigSchema = () => ({})", shortCircuit: true };
    }
    if (specifier === "node:timers/promises" && context.parentURL?.includes("/index.ts?fixture=")) {
      return { url: "data:text/javascript,export const setTimeout = globalThis[Symbol.for('openmax.new-member-test-delay')]", shortCircuit: true };
    }
    return next(specifier, context);
  },
});
let fixtureId = 0;
after(() => hook.deregister());

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function until(check: () => boolean, label: string) {
  const deadline = Date.now() + 2_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, label);
    await delay(2);
  }
}

async function harness(t: TestContext, { temporary = false, localOwner = false } = {}) {
  const { default: plugin } = await import(`../index.ts?fixture=${++fixtureId}`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openmax-new-member-"));
  const dir = temporary ? path.join(root, "openclaw-openmax") : path.join(root, "plugins", "openclaw-openmax");
  if (temporary) t.mock.method(os, "tmpdir", () => root);
  fs.mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, "new-member.json");
  const session = path.join(dir, `session-${orgId}.json`);
  const kv = path.join(dir, "kv.json");
  const events: Array<{ name: string; value?: any }> = [];
  const record = (name: string, value?: unknown) => events.push({ name, value });
  let status: () => [number, unknown] = () => [200, 0];
  const server = await startOwnerFixture(record, () => cfg.channels.openmax.owner?.memberId, {
    numericIds: true,
    route({ path, method, reply }: any) {
      if (path !== "/sync/status" || method !== "GET") return false;
      const [code, value] = status();
      record("status", { code, value });
      reply({ last_delivered_seq: value }, code);
      return true;
    },
  });
  const cfg = { channels: { openmax: {
    coreUrl: `http://127.0.0.1:${server.port}`,
    wsUrl: `ws://127.0.0.1:${server.port}/ws`,
    orgId, agentId, agentToken: "fixture-key",
    owner: localOwner ? { memberId: ownerId } : undefined,
  } } };
  const accounts: Array<{ controller: AbortController; done: Promise<void> }> = [];
  let gateway: any;
  let channel: any;
  let deliver = async () => {};
  plugin.register({
    runtime: {
      state: temporary ? {} : { resolveStateDir: () => root },
      config: {
        current: () => cfg,
        async mutateConfigFile({ mutate }: any) { await mutate(cfg); },
      },
      channel: {
        routing: { resolveAgentRoute: () => ({ sessionKey: "fixture" }) },
        reply: {
          resolveEnvelopeFormatOptions: () => ({}),
          formatAgentEnvelope: ({ body }: any) => body,
          finalizeInboundContext: (ctx: any) => ctx,
          async dispatchReplyWithBufferedBlockDispatcher({ ctx, dispatcherOptions }: any) {
            record("dispatch", ctx.MessageSid);
            await deliver();
            await dispatcherOptions.deliver({ text: "fixture reply" });
          },
        },
      },
    },
    registerChannel({ plugin }: any) { gateway = plugin.gateway; channel = plugin; },
    logger: { info() {} },
  } as any);
  t.after(async () => {
    for (const account of accounts) account.controller.abort();
    await Promise.all(accounts.map((account) => account.done));
    try {
      await server.close();
      server.check();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  return {
    root, marker, session, kv, server, cfg,
    seed(member = agentId) { fs.writeFileSync(marker, JSON.stringify({ org_id: orgId, member_id: member })); },
    found(name: string) { return events.filter((event) => event.name === name); },
    setStatus(fn: typeof status) { status = fn; },
    setDelivery(fn: typeof deliver) { deliver = fn; },
    send(text: string) {
      return channel.outbound.sendText({ cfg, to: server.conversationId(ownerId), text });
    },
    start() {
      const controller = new AbortController();
      const done = gateway.startAccount({
        cfg, abortSignal: controller.signal,
        log: {
          info: (message: string) => record("info", message),
          warn: (message: string) => record("warn", message),
          error: (message: string) => record("error", message),
        },
      });
      const account = { controller, done };
      accounts.push(account);
      return account;
    },
    events,
  };
}

test("clears the migrated ledger and catches up the first DM after Owner sync", async (t) => {
  const h = await harness(t);
  h.seed();
  fs.writeFileSync(h.kv, JSON.stringify({ "inbox-default.json": '{"acked_seq":73,"received":[]}', unrelated: "keep" }));
  const id = h.server.dm(ownerId, "before connecting", { live: false });
  h.start();
  await until(() => h.server.replies.length === 1, "first DM reply");
  const names = h.events.map((entry) => entry.name);
  assert.ok(names.includes("self-read"));
  assert.ok(names.indexOf("self-read") < names.indexOf("status"));
  assert.ok(names.indexOf("status") < names.indexOf("ticket"));
  assert.equal(h.found("ws-open")[0].value.owner, ownerId);
  assert.equal(h.server.replies[0].text, "fixture reply");
  assert.deepEqual(h.found("dispatch").map(({ value }) => String(value)), [String(id)]);
  assert.equal(fs.existsSync(h.marker), false);
  const kv = JSON.parse(fs.readFileSync(h.kv, "utf8"));
  assert.equal(kv.unrelated, "keep");
  assert.equal(kv["inbox-default.json"], undefined);
});

test("a truncated KV is rebuilt and the waiting first DM gets a reply", async (t) => {
  const h = await harness(t, { localOwner: true });
  h.seed();
  fs.writeFileSync(h.kv, "{");
  const id = h.server.dm(ownerId, "waiting before startup", { live: false });
  h.start();
  await until(() => h.server.replies.length === 1, "reply after rebuilding KV");
  assert.equal(h.found("dispatch").length, 1);
  assert.equal(h.found("dispatch")[0].value, String(id));
  assert.equal(h.server.replies[0].text, "fixture reply");
  assert.equal(fs.existsSync(h.marker), false);
  const kv = JSON.parse(fs.readFileSync(h.kv, "utf8"));
  assert.equal(typeof kv[`inbox-${orgId}.json`], "string");
});

for (const kind of ["wrong member", "positive watermark", "invalid marker"] as const) {
  test(`${kind} does not replay previous DMs`, async (t) => {
    const h = await harness(t, { localOwner: true });
    h.seed(kind === "wrong member" ? ownerId : agentId);
    if (kind === "invalid marker") fs.writeFileSync(h.marker, "{");
    if (kind === "positive watermark") {
      h.setStatus(() => [200, 1]);
      fs.writeFileSync(h.session, '{"sync_seq":1}');
    }
    const prior = h.server.dm(ownerId, "old", { live: false });
    h.start();
    await until(() => h.found("sync").length > 0, "initial sync");
    const live = h.server.dm(ownerId, "live");
    await until(() => h.server.replies.length === 1, "live reply");
    assert.deepEqual(h.found("dispatch").map(({ value }) => value), [String(live)]);
    assert.ok(h.found("dispatch").every(({ value }) => String(value) !== String(prior)));
    assert.equal(fs.existsSync(h.marker), kind !== "positive watermark");
    assert.equal(h.found("status").length, kind === "positive watermark" ? 1 : 0);
  });
}

for (const phase of ["status", "invalid watermark", "ledger", "session", "unlink"] as const) {
  test(`startup retries a failed ${phase} before opening a socket`, async (t) => {
    const h = await harness(t);
    h.seed();
    h.server.dm(ownerId, "pre-connect", { live: false });
    let failed = false;
    function fail() {
      assert.equal(h.found("ticket").length, 0);
      assert.ok(fs.existsSync(h.marker));
      failed = true;
    }
    if (phase === "status" || phase === "invalid watermark") {
      h.setStatus(() => {
        if (failed) return [200, 0];
        fail();
        return phase === "status" ? [503, 0] : [200, "0"];
      });
    } else if (phase === "unlink") {
      const original = fs.unlinkSync;
      t.mock.method(fs, "unlinkSync", (file: string) => {
        if (!failed && file === h.marker) { fail(); throw new Error("fixture unlink failure"); }
        return original(file);
      });
    } else {
      const original = fs.renameSync;
      const target = phase === "ledger" ? h.kv : h.session;
      t.mock.method(fs, "renameSync", (from: string, to: string) => {
        if (!failed && to === target && h.found("status").length) {
          fail();
          throw new Error("fixture rename failure");
        }
        return original(from, to);
      });
    }
    h.start();
    await until(() => h.server.replies.length === 1, "reply after retry");
    assert.ok(failed);
    assert.equal(h.found("ticket").length, 1);
    assert.equal(h.found("status").length, 2);
  });
}

test("Owner errors keep the marker pending until Owner sync succeeds", async (t) => {
  const h = await harness(t);
  h.seed();
  h.server.failSelfReads(1);
  h.server.dm(ownerId, "pre-connect", { live: false });
  h.setStatus(() => {
    assert.equal(h.found("self-read")[0].value.failed, true);
    assert.equal(h.found("self-read")[1].value.failed, false);
    assert.equal(h.found("ticket").length, 0);
    assert.ok(fs.existsSync(h.marker));
    return [200, 0];
  });
  h.start();
  await until(() => h.server.replies.length === 1, "reply after Owner recovery");
});

test("cancelling an outstanding Owner request leaves the marker untouched", async (t) => {
  const h = await harness(t);
  h.seed();
  const original = globalThis.fetch;
  const entered = deferred();
  const unblock = deferred();
  t.after(() => unblock.resolve());
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    if (String(input).endsWith(`/members/${agentId}`)) {
      entered.resolve();
      await unblock.promise;
    }
    return original(input, init);
  });
  const account = h.start();
  await entered.promise;
  account.controller.abort();
  await account.done;
  unblock.resolve();
  assert.ok(fs.existsSync(h.marker));
  assert.equal(h.found("status").length, 0);
  assert.equal(h.found("ticket").length, 0);
});

test("cancelling at marker deletion leaves catch-up armed for the next startup", async (t) => {
  const h = await harness(t);
  h.seed();
  h.server.dm(ownerId, "pre-connect", { live: false });
  const original = fs.unlinkSync;
  let cancelled = false;
  t.mock.method(fs, "unlinkSync", (file: string) => {
    original(file);
    if (file === h.marker) {
      cancelled = true;
      first.controller.abort();
    }
  });
  const first = h.start();
  await first.done;
  assert.equal(cancelled, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.session, "utf8")), { inbox_started: true });
  assert.equal(h.found("ticket").length, 0);
  h.start();
  await until(() => h.server.replies.length === 1, "reply after restart");
  assert.equal(h.found("status").length, 1);
});

test("replacement waits for the old SDK bridge to save and the wait can be cancelled", async (t) => {
  const h = await harness(t, { localOwner: true });
  const before = h.server.dm(ownerId, "previous membership", { live: false });
  const old = h.start();
  await until(() => h.found("sync").length > 0, "old bridge inbox seek");
  await until(() => fs.existsSync(h.session), "old bridge cursor persisted");
  const held = deferred();
  const stop = CwsAgentBridge.prototype.stop;
  let first = true;
  t.mock.method(CwsAgentBridge.prototype, "stop", async function (this: CwsAgentBridge) {
    if (first) {
      first = false;
      await held.promise;
    }
    return stop.call(this);
  });
  try {
    old.controller.abort();
    await until(() => !first, "old bridge entered stop");
    h.seed();
    const cancelled = h.start();
    cancelled.controller.abort();
    await cancelled.done;
    assert.ok(fs.existsSync(h.marker));
    h.start();
    await delay(200);
    assert.equal(h.found("status").length, 0);
    assert.equal(h.found("ticket").length, 1);
    assert.ok(fs.existsSync(h.marker));
  } finally {
    held.resolve();
  }
  await old.done;
  await until(() => h.server.replies.length === 1, "replacement replayed DM");
  assert.equal(h.found("dispatch")[0].value, String(before));
  assert.equal(h.found("dispatch").length, 1);
});

test("temporary storage leaves the marker alone and does not opt in to durable delivery", async (t) => {
  const h = await harness(t, { temporary: true, localOwner: true });
  const start = CwsAgentBridge.prototype.start;
  let durable: unknown = true;
  t.mock.method(CwsAgentBridge.prototype, "start", function (this: any) {
    durable = this.providers.storage.durable;
    return start.call(this);
  });
  h.seed();
  h.start();
  await until(() => h.found("ws-open").length > 0, "temporary bridge connected");
  assert.equal(durable, undefined);
  assert.ok(fs.existsSync(h.marker));
  assert.equal(h.found("status").length, 0);
});

test("a reconnect sees the in-flight DM in sync and still replies once with persistent storage", async (t) => {
  const h = await harness(t, { localOwner: true });
  h.seed();
  const entered = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  h.setDelivery(async () => { entered.resolve(); await release.promise; });
  const reconnect = WsClient.prototype._scheduleReconnect;
  t.mock.method(WsClient.prototype, "_scheduleReconnect", function (this: any, rateLimited: boolean) {
    this.reconnectMaxMs = 1;
    return reconnect.call(this, rateLimited);
  });
  h.start();
  await until(() => h.found("sync").length === 1, "initial empty sync");
  const id = h.server.dm(ownerId, "live during first connection");
  await entered.promise;
  h.server.connections[0].terminate();
  await until(() => h.found("sync").length >= 2, "reconnect sync");
  assert.deepEqual(h.found("sync").at(-1)?.value, { since: 0, inboxSize: 1 });
  await until(() => h.found("info").some(({ value }) => String(value).includes("sync caught up")), "reconnect processed queued event");
  assert.deepEqual(h.found("dispatch").map(({ value }) => value), [String(id)]);
  assert.equal(h.server.replies.length, 0);
  release.resolve();
  await until(() => h.server.replies.length === 1, "in-flight DM reply");
});

test("uses a legacy mention registry with exact matching and preserves adjacent state", async (t) => {
  const h = await harness(t, { localOwner: true });
  const ledger = '{"acked_seq":3,"received":[5]}';
  fs.writeFileSync(h.kv, JSON.stringify({
    "mention-registry.json": JSON.stringify({ [h.server.conversationId(ownerId)]: { ann: "Ann" } }),
    [`inbox-${orgId}.json`]: ledger,
    "tokens/other.json": "other-token-fixture",
  }));
  h.start();
  await until(() => h.found("ws-open").length === 1, "SDK connected with legacy state");
  const tokens = JSON.parse(fs.readFileSync(h.kv, "utf8"))[`tokens/${orgId}.json`];
  assert.ok(tokens);
  await h.send("@anna @ann");
  assert.equal(h.server.replies[0].text, "@anna @Ann");
  const saved = JSON.parse(fs.readFileSync(h.kv, "utf8"));
  assert.equal(saved[`inbox-${orgId}.json`], ledger);
  assert.equal(saved[`tokens/${orgId}.json`], tokens);
  assert.equal(saved["tokens/other.json"], "other-token-fixture");
});

test("close code 4007 stops reconnect and a replacement credential connects", async (t) => {
  const h = await harness(t, { localOwner: true });
  const reconnect = t.mock.method(WsClient.prototype, "_scheduleReconnect");
  const first = h.start();
  await until(() => h.found("ws-open").length === 1, "first credential connected");
  h.server.connections[0].close(4007, "fixture revoked");
  await until(() => h.found("error").some(({ value }) => String(value).includes("terminated code=4007")), "terminal error logged");
  assert.equal(h.found("error").filter(({ value }) => String(value).includes("terminated code=4007")).length, 1);
  assert.equal(reconnect.mock.callCount(), 0);
  assert.equal(h.found("ticket").length, 1);
  first.controller.abort();
  await first.done;
  h.cfg.channels.openmax.agentToken = "replacement-fixture-key";
  h.start();
  await until(() => h.found("ws-open").length === 2, "replacement credential connected");
  assert.equal(h.found("exchange").length, 2);
});

test("a cached startup with a local Owner still exchanges the current key before checking the marker", async (t) => {
  const h = await harness(t, { localOwner: true });
  const first = h.start();
  await until(() => h.found("sync").length > 0, "initial inbox seek");
  first.controller.abort();
  await first.done;
  assert.equal(h.found("exchange").length, 1);
  h.seed();
  h.server.failSelfReads(1);
  h.server.dm(ownerId, "first queued DM", { live: false });
  h.setStatus(() => {
    assert.equal(h.found("exchange").length, 2);
    assert.ok(h.found("self-read").some(({ value }) => value.failed));
    return [200, 0];
  });
  h.start();
  await until(() => h.server.replies.length === 1, "fresh exchange allowed catch-up");
});

test("an unreadable KV is preserved until it can be read safely", async (t) => {
  const h = await harness(t, { localOwner: true });
  h.seed();
  h.server.dm(ownerId, "queued DM", { live: false });
  const original = fs.readFileSync;
  const contents = JSON.stringify({ "tokens/other.json": "keep", "mention-registry.json": "{}" });
  fs.writeFileSync(h.kv, contents);
  let blocked = true;
  let attempted = false;
  t.mock.method(fs, "readFileSync", (file: any, ...args: any[]) => {
    if (blocked && file === h.kv) {
      attempted = true;
      throw new Error("fixture read failure");
    }
    return original(file, ...args);
  });
  h.start();
  await until(() => h.found("warn").some(({ value }) => String(value).includes("new-member startup failed")), "KV failure reached marker processing");
  assert.ok(attempted);
  assert.equal(original(h.kv, "utf8"), contents);
  assert.equal(h.found("ticket").length, 0);
  assert.ok(fs.existsSync(h.marker));
  blocked = false;
  await until(() => h.server.replies.length === 1, "reply after KV recovery");
  assert.equal(JSON.parse(original(h.kv, "utf8"))["tokens/other.json"], "keep");
});

test("a process killed after saving catch-up state replays the waiting DM once", async (t) => {
  const h = await harness(t, { localOwner: true });
  h.seed();
  const id = h.server.dm(ownerId, "queued before the crash", { live: false });
  const childScript = `
    import fs from "node:fs";
    import { registerHooks } from "node:module";

    const [root, marker, cfgJson] = process.argv.slice(1);
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "openclaw/plugin-sdk/core") {
          return { url: "data:text/javascript,export const emptyPluginConfigSchema = () => ({})", shortCircuit: true };
        }
        return next(specifier, context);
      },
    });
    const { default: plugin } = await import("./index.ts");
    const cfg = JSON.parse(cfgJson);
    const unlink = fs.unlinkSync;
    fs.unlinkSync = (file) => {
      unlink(file);
      if (file === marker) process.kill(process.pid, "SIGKILL");
    };
    let gateway;
    plugin.register({
      runtime: { state: { resolveStateDir: () => root } },
      registerChannel({ plugin }) { gateway = plugin.gateway; },
      logger: { info() {} },
    });
    await gateway.startAccount({ cfg });
    process.exitCode = 1;
  `;
  const child = spawn(process.execPath, [
    "--experimental-strip-types", "--input-type=module", "-e", childScript,
    h.root, h.marker, JSON.stringify(h.cfg),
  ], { cwd: new URL("..", import.meta.url), stdio: "ignore" });
  const exit = once(child, "exit");
  try {
    const result = await Promise.race([exit, delay(2_000, null, { signal: t.signal, ref: false })]);
    assert.deepEqual(result, [null, "SIGKILL"]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exit;
    }
  }
  assert.equal(h.found("ticket").length, 0);
  assert.equal(fs.existsSync(h.marker), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.session, "utf8")), { inbox_started: true });
  h.start();
  await until(() => h.server.replies.length === 1, "reply after process crash");
  assert.deepEqual(h.found("dispatch").map(({ value }) => value), [String(id)]);
});
