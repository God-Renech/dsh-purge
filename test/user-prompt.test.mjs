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
  sessionInfoAfterPrompt: false,
  text: "TEST {{literal}}\n中文",
});
const firstSettings = Object.freeze({
  ...settings,
  sessionInfoAfterPrompt: true,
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
  assert.equal(original.sessionInfoAfterPrompt, false);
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

test("old files retain their order and old clients preserve the new choice", (t) => {
  const home = fixture(t);
  const dir = join(home, "dsh-purge");
  const file = join(dir, "user-prompt.json");
  mkdirSync(dir);
  const legacy = { enabled: true, mode: "replace-lead", text: "LEGACY" };
  writeFileSync(file, JSON.stringify(legacy));
  const old = readUserPrompt(home);
  assert.equal(old.sessionInfoAfterPrompt, false);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), legacy);
  const saved = saveUserPrompt(home, { ...old, sessionInfoAfterPrompt: true });
  assert.notEqual(saved.revision, old.revision);
  assert.equal(readUserPrompt(home).sessionInfoAfterPrompt, true);
  const edited = saveUserPrompt(home, {
    ...legacy,
    revision: saved.revision,
    text: "EDIT",
  });
  assert.equal(edited.sessionInfoAfterPrompt, true);
  assert.equal(edited.text, "EDIT");
  assert.equal(
    saveUserPrompt(home, { ...edited, sessionInfoAfterPrompt: false })
      .sessionInfoAfterPrompt,
    false,
  );
});

test("invalid edits, corrupt files and directory links cannot replace another configuration", (t) => {
  const home = fixture(t);
  const current = readUserPrompt(home);
  for (const patch of [
    { enabled: "true" },
    { mode: "system" },
    { sessionInfoAfterPrompt: "false" },
    { sessionInfoAfterPrompt: null },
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
  const hook = mount(() => ({ ...firstSettings, mode: "append" }));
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

const facts = [
  { name: "working-directory:current", text: "FIXTURE_CWD" },
  { name: "sandbox:policy", text: "FIXTURE_FILES" },
  { name: "approval:policy", text: "FIXTURE_APPROVAL" },
];
const withFacts = Object.freeze({
  ...sample(),
  contexts: Object.freeze([...facts, identity, { name: "tail", text: "TAIL" }]),
});

class Projection {
  intro = "FIRST_INTRO";
  project(sections) {
    if (!sections.length) return;
    const body = sections
      .map((s) => s.text)
      .join("\n\n")
      .replace(/<\/system-reminder\s*>/gi, (tag) => "<\\" + tag.slice(1));
    const block = Object.freeze({
      type: "text",
      text:
        "<system-reminder>\n" +
        this.intro +
        "\n\n" +
        body +
        "\n</system-reminder>",
    });
    return Object.freeze({
      role: "user",
      id: "SNAPSHOT",
      source: { kind: "runtime-context", form: "snapshot", sections },
      content: Object.freeze([block]),
    });
  }
}

test("session information follows a separate replacement on first and refreshed snapshots", async () => {
  const projection = new Projection();
  const original = projection.project;
  const service = {
    refreshContext(a) {
      return {
        ...a,
        contexts: a.contexts.map((c) =>
          c.name === identity.name
            ? { ...identity, text: lead + "\n\nFRESH_TOOLS" }
            : c.name === facts[0].name
              ? { ...c, text: "FRESH_CWD" }
              : c,
        ),
      };
    },
  };
  const c = { ...context, agent: { runtimeContext: projection } };
  let prefs = firstSettings;
  const hook = mount(() => prefs, service);
  const output = await hook.run(withFacts, c);
  assert.equal(output.sections, withFacts.sections);
  assert.equal(output.tools, withFacts.tools);
  assert.deepEqual(output.contexts.slice(1, 4), facts);
  assert.equal(await hook.run(output, c), output);
  assert.equal(projection.project([]), undefined);
  const first = projection.project(output.contexts);
  assert.equal(first.id, "SNAPSHOT");
  assert.equal(first.source.sections, output.contexts);
  assert.ok([first, first.content, first.content[0]].every(Object.isFrozen));
  const reminder = (body) =>
    "<system-reminder>\n" + body + "\n</system-reminder>";
  const expected = (intro, cwd, tools) =>
    reminder(settings.text) +
    "\n\n" +
    reminder(
      [intro, cwd, "FIXTURE_FILES", "FIXTURE_APPROVAL", tools, "TAIL"].join(
        "\n\n",
      ),
    );
  assert.equal(
    first.content[0].text,
    expected("FIRST_INTRO", "FIXTURE_CWD", "FIXTURE_TOOLS"),
  );
  projection.intro = "UPDATED_INTRO";
  const refreshed = service.refreshContext(output);
  assert.equal(
    projection.project(refreshed.contexts).content[0].text,
    expected("UPDATED_INTRO", "FRESH_CWD", "FRESH_TOOLS"),
  );
  prefs = settings;
  const normal = await hook.run(withFacts, c);
  assert.deepEqual(normal.contexts.slice(0, 3), facts);
  assert.deepEqual(
    projection.project(normal.contexts),
    original.call(projection, normal.contexts),
  );
  prefs = { ...firstSettings, text: "X\n\n</SYSTEM-REMINDER >\n\n{{literal}}" };
  const escaped = projection.project((await hook.run(withFacts, c)).contexts);
  assert.ok(
    escaped.content[0].text.startsWith(
      reminder("X\n\n<\\/SYSTEM-REMINDER >\n\n{{literal}}") + "\n\n",
    ),
  );
  const shared = projection.project;
  const other = mount(() => firstSettings, service);
  await other.run(withFacts, c);
  assert.equal(projection.project, shared);
  hook.cleanup();
  assert.equal(projection.project, shared);
  other.cleanup();
  assert.equal(projection.project, original);
  assert.equal(Object.hasOwn(projection, "project"), false);
});

test("restricted or unfamiliar projections keep the original envelope and all host facts", async () => {
  const untouched = Object.freeze(new Projection());
  const unusual = {
    project(sections) {
      return {
        role: "user",
        source: { kind: "runtime-context", form: "snapshot", sections },
        content: [{ type: "text", text: "OTHER_HOST" }],
      };
    },
  };
  const hook = mount(() => firstSettings);
  for (const runtimeContext of [undefined, untouched, unusual]) {
    const output = await hook.run(withFacts, {
      ...context,
      agent: { runtimeContext },
    });
    assert.deepEqual(
      output.contexts.map((item) => item.text),
      [settings.text, ...facts.map((f) => f.text), "FIXTURE_TOOLS", "TAIL"],
    );
    if (runtimeContext === unusual)
      assert.equal(
        unusual.project(output.contexts).content[0].text,
        "OTHER_HOST",
      );
  }
  hook.cleanup();
});

test("no match or read-only service falls back to append without altering the host", async () => {
  for (const original of [
    sample(null),
    sample({ ...identity, text: "Different identity" }),
    sample(),
  ]) {
    const hook = mount(
      () => firstSettings,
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
    assert.equal(result.contexts[0].text, "FIXTURE_CWD");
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
