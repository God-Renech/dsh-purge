import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_USER_PROMPT,
  USER_PROMPT_LIMIT,
  readUserPrompt,
  saveUserPrompt,
} from "../lib/user-prompt.js";
import { installUserReminder } from "../lib/user-reminder.js";
import { injectionPolicy } from "../lib/preset-injection.js";

const lead = 'You are the root agent. Your name is "lead".';
const identity = {
  name: "subagent:identity",
  text: lead + "\n\nFIXTURE_TOOLS",
  interpolate: false,
};
const settings = Object.freeze({
  enabled: true,
  mode: "replace-lead",
  text: "TEST {{literal}}\n中文",
});
const context = {
  session: { id: "test", header: { agentPreset: "standard" } },
};
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "purge-user-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("new user settings are opt-in, private, independently saved and revision checked", (t) => {
  const home = fixture(t);
  const original = readUserPrompt(home);
  assert.equal(original.enabled, false);
  assert.equal(original.mode, "append");
  assert.equal(original.text, DEFAULT_USER_PROMPT);
  assert.deepEqual(readdirSync(home), []);
  const saved = saveUserPrompt(home, {
    ...original,
    ...settings,
    extra: "DROP",
  });
  assert.notEqual(saved.revision, original.revision);
  assert.deepEqual(readUserPrompt(home), {
    ...settings,
    revision: saved.revision,
  });
  assert.deepEqual(readdirSync(home), ["dsh-purge"]);
  assert.deepEqual(readdirSync(join(home, "dsh-purge")), ["user-prompt.json"]);
  assert.throws(() => saveUserPrompt(home, original), {
    code: "USER_PROMPT_CONFLICT",
  });
  assert.deepEqual(readUserPrompt(home), saved);
  const disabled = saveUserPrompt(home, { ...saved, enabled: false });
  assert.equal(disabled.text, settings.text);
  assert.equal(disabled.enabled, false);
  assert.equal(
    saveUserPrompt(home, { ...disabled, text: DEFAULT_USER_PROMPT }).text,
    DEFAULT_USER_PROMPT,
  );
});

test("invalid edits, corrupt files and directory links cannot replace another configuration", (t) => {
  const home = fixture(t);
  const current = readUserPrompt(home);
  for (const patch of [
    { enabled: "true" },
    { mode: "system" },
    { text: null },
    { text: " " },
    { text: "\0" },
    { text: "x".repeat(USER_PROMPT_LIMIT + 1) },
    { revision: null },
  ])
    assert.throws(() => saveUserPrompt(home, { ...current, ...patch }), {
      code: "USER_PROMPT_INVALID",
    });
  assert.deepEqual(readdirSync(home), []);
  const dir = join(home, "dsh-purge");
  const file = join(dir, "user-prompt.json");
  mkdirSync(dir);
  writeFileSync(file, "{bad");
  assert.throws(() => readUserPrompt(home), { code: "USER_PROMPT_INVALID" });
  assert.throws(() => saveUserPrompt(home, current), {
    code: "USER_PROMPT_INVALID",
  });
  assert.equal(readFileSync(file, "utf8"), "{bad");
  const other = fixture(t);
  symlinkSync(
    dir,
    join(other, "dsh-purge"),
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.throws(() => saveUserPrompt(other, current), /outside allowed roots/);
  assert.equal(readFileSync(file, "utf8"), "{bad");
});

function sample(id = identity) {
  return Object.freeze({
    contexts: Object.freeze([
      { name: "cwd", text: "FIXTURE_CWD" },
      ...(id ? [Object.freeze(id)] : []),
      { name: "other", text: lead },
    ]),
    sections: Object.freeze([{ name: "system", text: "FIXTURE_SYSTEM" }]),
    tools: Object.freeze([]),
  });
}

function mount(read = () => settings, service = {}) {
  let listener, cleanup;
  installUserReminder(
    {
      systemPrompt: service,
      on(event, fn) {
        assert.equal(event, "system-prompt/assemble");
        listener = fn;
        return () => {};
      },
      effect(init) {
        cleanup = init();
      },
    },
    read,
  );
  return {
    run: (input, c = context) => listener(input, c, async () => input),
    listener,
    cleanup,
  };
}

test("append mode preserves host state and user content is not interpolated or duplicated", async () => {
  const original = sample();
  const hook = mount(() => ({ ...settings, mode: "append" }));
  const output = await hook.run(original);
  assert.deepEqual(
    output.contexts.map((item) => item.text),
    ["FIXTURE_CWD", identity.text, settings.text, lead],
  );
  assert.equal(output.contexts[2].interpolate, false);
  assert.equal(output.sections, original.sections);
  assert.equal(output.tools, original.tools);
  assert.equal(await hook.run(output), output);
  assert.deepEqual(original, sample());
  hook.cleanup();
  assert.equal(await hook.run(original), original);
});

test("replacement only removes the lead sentence and survives a provider refresh", async () => {
  const service = {
    refreshContext(a) {
      return {
        ...a,
        contexts: a.contexts.map((c) =>
          c.name === identity.name
            ? { ...identity, text: lead + "\n\nFRESH_TOOLS" }
            : c,
        ),
      };
    },
  };
  const initial = service.refreshContext;
  const hook = mount(undefined, service);
  const output = await hook.run(sample());
  assert.deepEqual(
    output.contexts.map((c) => c.text),
    ["FIXTURE_CWD", settings.text, "FIXTURE_TOOLS", lead],
  );
  const refreshed = service.refreshContext(output);
  assert.deepEqual(
    refreshed.contexts.map((c) => c.text),
    ["FIXTURE_CWD", settings.text, "FRESH_TOOLS", lead],
  );
  assert.equal(
    service.refreshContext(sample()).contexts[1].text,
    lead + "\n\nFRESH_TOOLS",
  );
  const wrapper = service.refreshContext;
  const other = mount(undefined, service);
  await other.run(sample());
  assert.equal(
    service.refreshContext,
    wrapper,
    "overlapping reloads share the wrapper",
  );
  hook.cleanup();
  assert.equal(service.refreshContext, wrapper);
  other.cleanup();
  assert.equal(service.refreshContext, initial);
});

test("no match or read-only service falls back to append without altering the host", async () => {
  for (const original of [
    sample(null),
    sample({ ...identity, text: "Different identity" }),
    sample(),
  ]) {
    const hook = mount(
      undefined,
      Object.freeze({
        refreshContext(a) {
          return a;
        },
      }),
    );
    const result = await hook.run(original);
    assert.deepEqual(
      result.contexts.filter((c) => c.text !== settings.text),
      original.contexts,
    );
    assert.equal(
      result.contexts.filter((c) => c.text === settings.text).length,
      1,
    );
    hook.cleanup();
  }
});

test("native optional context respects suppression, supports literal text and refreshes only once", async () => {
  let provider;
  const service = {
    getContextOrder: (name) =>
      name === "SUBAGENT_DELEGATION" ? 120 : undefined,
    context(entry) {
      provider = entry;
    },
    refreshContext(a) {
      return {
        ...a,
        contexts: a.contexts.map((c) => {
          if (c.name === identity.name) return identity;
          if (c.name === provider.name)
            return { ...c, text: provider.text(context) };
          return c;
        }),
      };
    },
  };
  let prefs = { ...settings, enabled: false };
  const hook = mount(() => prefs, service);
  assert.equal(provider.order, 121);
  assert.equal(provider.interpolate, false);
  assert.equal(provider.text(context), "");
  const original = sample();
  const assemble = () =>
    hook.run({
      ...original,
      contexts: [
        ...original.contexts,
        { name: provider.name, text: provider.text(context) },
      ],
    });
  prefs = settings;
  assert.equal(
    await hook.run(original),
    original,
    "suppressed provider cannot drop the lead sentence",
  );
  const initial = await assemble();
  const replaced = service.refreshContext(initial);
  assert.deepEqual(
    replaced.contexts.map((c) => c.text),
    ["FIXTURE_CWD", settings.text, "FIXTURE_TOOLS", lead],
  );
  prefs = { ...settings, mode: "append" };
  const next = await assemble();
  const appended = service.refreshContext(next);
  assert.deepEqual(
    appended.contexts.map((c) => c.text),
    ["FIXTURE_CWD", identity.text, settings.text, lead],
  );
  hook.cleanup();
  assert.equal(provider.text(context), "");
});

test("master switch, exclusions and subagents are respected, independent of main system layer", async () => {
  const original = sample();
  for (const cfg of [
    { enabled: false },
    { excludePresets: ["standard"] },
    { excludeSessions: ["test"] },
    { layers: { main: false, boost: false, protocol: false } },
  ]) {
    const hook = mount((c) =>
      injectionPolicy(cfg, c, "user").allowed ? settings : null,
    );
    const result = await hook.run(original);
    assert.equal(result !== original, !!cfg.layers);
    hook.cleanup();
  }
  for (const read of [
    () => ({ ...settings, enabled: false }),
    () => {
      throw Error("bad settings");
    },
  ]) {
    const hook = mount(read);
    assert.equal(await hook.run(original), original);
    hook.cleanup();
  }
  const hook = mount();
  assert.equal(await hook.run(original, {}), original);
  assert.equal(
    await hook.run(original, {
      agent: { session: { header: { origin: "subagent" } } },
    }),
    original,
  );
  await assert.rejects(
    hook.listener(original, context, async () => {
      throw Error("host failure");
    }),
    /host failure/,
  );
  hook.cleanup();
});
