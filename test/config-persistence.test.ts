import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { writeOpenMaxAccess, writeOpenMaxOwner } from "../helpers.ts";

test("the plugin imports SDK symbols from the core entry point", () => {
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  const imports = [...source.matchAll(/\bfrom\s+["'](openclaw\/plugin-sdk[^"']*)["']/g)];
  assert.deepEqual(imports.map((match) => match[1]), [
    "openclaw/plugin-sdk/core",
    "openclaw/plugin-sdk/core",
  ]);
});

const existingOwner = { memberId: "old-owner", name: "Previous Owner" };
const existingAccess = { dmPolicy: "owner" };
const cases = [
  {
    field: "owner",
    write: (config: Parameters<typeof writeOpenMaxOwner>[0]) =>
      writeOpenMaxOwner(config, "new-owner", "New Owner"),
    expected: { memberId: "new-owner", name: "New Owner" },
  },
  {
    field: "access",
    write: (config: Parameters<typeof writeOpenMaxAccess>[0]) =>
      writeOpenMaxAccess(config, { dmAllowFrom: ["member"] }),
    expected: { dmAllowFrom: ["member"] },
  },
] as const;

function initialConfig() {
  return {
    channels: {
      openmax: { owner: existingOwner, access: existingAccess, orgId: "org" },
      other: { enabled: true },
    },
    agents: { defaults: { model: "test/default" } },
  };
}

for (const { field, write, expected } of cases) {
  test(`saving ${field} edits the current draft with automatic reload`, async () => {
    const draft = initialConfig();
    const expectedConfig = initialConfig();
    const currentModel = "test/updated";
    draft.agents.defaults.model = currentModel;
    expectedConfig.agents.defaults.model = currentModel;
    Object.assign(expectedConfig.channels.openmax, { [field]: expected });
    let calls = 0;

    await write({
      current() { assert.fail("the transaction supplies the current draft"); },
      async writeConfigFile() { assert.fail("the transaction replaces the legacy write"); },
      async mutateConfigFile({ afterWrite, mutate }) {
        calls++;
        assert.deepEqual(afterWrite, { mode: "auto" });
        mutate(draft);
      },
    });

    assert.equal(calls, 1);
    assert.deepEqual(draft, expectedConfig);
  });

  test(`saving ${field} through the legacy writer leaves the live snapshot intact`, async () => {
    const live = initialConfig();
    const expectedConfig = initialConfig();
    Object.assign(expectedConfig.channels.openmax, { [field]: expected });
    let calls = 0;

    await write({
      loadConfig: () => live,
      async writeConfigFile(written) {
        calls++;
        assert.deepEqual(written, expectedConfig);
        assert.notEqual(written, live);
      },
    });

    assert.equal(calls, 1);
    assert.deepEqual(live, initialConfig());
  });
}
