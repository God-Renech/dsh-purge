// DSH renders runtime contexts into a user-role reminder after the typed message.
// Only touch the named context. Never scan chat text for reminder-like strings.
const USER = "dsh-purge:user";
const REPLACE = "dsh-purge:user:replace-lead";
// A distinct section name makes an order-only change visible to snapshot deduplication.
const FIRST = "dsh-purge:user:replace-lead:first";
const IDENTITY = "subagent:identity";
const LEAD = /^You are the root agent\. Your name is "lead"\.(?=\s|$)/;
const GUARD = Symbol.for("dsh-purge.user-reminder.guard");

function isReplacement(item) {
  return item?.name === REPLACE || item?.name === FIRST;
}

function isLead(item) {
  return (
    item?.name === IDENTITY &&
    typeof item.text === "string" &&
    LEAD.test(item.text)
  );
}

// Keep the host's tool guidance and any future text after the lead sentence.
function omitLead(assembly) {
  const contexts = assembly?.contexts;
  if (!Array.isArray(contexts) || !contexts.some(isReplacement))
    return assembly;
  const index = contexts.findIndex(isLead);
  if (index < 0) return assembly;
  const next = contexts.slice();
  const identity = next[index];
  next[index] = {
    ...identity,
    text: identity.text.replace(LEAD, "").trimStart(),
  };
  return { ...assembly, contexts: next };
}

// DSH adds the session introduction *after* rendering the named contexts.
// Give the replacement its own reminder before that introduction. Preserve the
// host's exact initial/update wording, escaped body, snapshot metadata and ID.
function splitFirstReminder(message) {
  const source = message?.source;
  const first = source?.sections?.[0];
  if (
    message?.role !== "user" ||
    source?.kind !== "runtime-context" ||
    source.form !== "snapshot" ||
    first?.name !== FIRST ||
    typeof first.text !== "string" ||
    source.sections.length < 2 ||
    message.content?.length !== 1
  )
    return message;
  const block = message.content[0];
  const open = "<system-reminder>\n";
  const close = "\n</system-reminder>";
  const text = block?.text;
  if (
    block?.type !== "text" ||
    typeof text !== "string" ||
    !text.startsWith(open) ||
    !text.endsWith(close)
  )
    return message;
  const introEnd = text.indexOf("\n\n", open.length);
  if (introEnd <= open.length) return message;
  const start = introEnd + 2;
  const escaped = first.text.replace(
    /<\/system-reminder\s*>/gi,
    (tag) => "<\\" + tag.slice(1),
  );
  // Leave unfamiliar host formats untouched. Never search for matching text
  // elsewhere in the snapshot or inspect any ordinary chat message.
  if (!text.startsWith(escaped + "\n\n", start)) return message;
  const rest = text.slice(0, start) + text.slice(start + escaped.length + 2);
  const updated = open + escaped + close + "\n\n" + rest;
  return Object.freeze({
    ...message,
    content: Object.freeze([Object.freeze({ ...block, text: updated })]),
  });
}

// Share bindings across Cordis proxies/reloads and restore the original property
// after the last owner leaves. Per-agent projections must not keep sessions alive.
function guardResult(target, key, transform, owners) {
  if (!target || typeof target[key] !== "function") return;
  const previous = Object.getOwnPropertyDescriptor(target, key);
  let slot = previous?.value?.[GUARD];
  if (!slot) {
    const original = target[key];
    function guarded(...args) {
      const result = Reflect.apply(original, this, args);
      return slot.owners.size ? transform(result) : result;
    }
    slot = {
      owners: new Set(),
      restore() {
        if (Object.getOwnPropertyDescriptor(target, key)?.value !== guarded)
          return;
        if (previous) Object.defineProperty(target, key, previous);
        else delete target[key];
      },
    };
    slot.ref = new WeakRef(slot);
    Object.defineProperty(guarded, GUARD, { value: slot });
    Object.defineProperty(target, key, {
      value: guarded,
      writable: true,
      configurable: true,
      enumerable: previous?.enumerable ?? false,
    });
  }
  slot.owners.add(owners);
  owners.add(slot.ref);
}

export function installUserReminder(ctx, readSettings) {
  const owners = new Set();
  let active = true;
  function current(context) {
    if (!active) return null;
    const session = context?.agent?.session ?? context?.session;
    if (!session || session.header?.origin === "subagent") return null;
    try {
      const settings = readSettings(context);
      return settings?.enabled && settings.text?.trim() ? settings : null;
    } catch {
      return null;
    } // A broken local file should never prevent a turn.
  }

  // An optional context follows the host's preset scope and suppression rules.
  // Older hosts expose only the assembly waterfall.
  const native = typeof ctx.systemPrompt?.context === "function";
  if (native) {
    ctx.systemPrompt.context({
      name: USER,
      order:
        (ctx.systemPrompt.getContextOrder?.("SUBAGENT_DELEGATION") ?? 120) + 1,
      interpolate: false,
      text: (context) => current(context)?.text ?? "",
    });
  }
  const dispose = ctx.on(
    "system-prompt/assemble",
    async (initial, context, next) => {
      const assembly = typeof next === "function" ? await next() : initial;
      const contexts = assembly?.contexts;
      if (!active || !Array.isArray(contexts) || contexts.some(isReplacement))
        return assembly;
      const userIndex = contexts.findIndex((c) => c?.name === USER);
      if (native ? !contexts[userIndex]?.text : userIndex >= 0) return assembly;
      const settings = current(context);
      if (!settings) return assembly;

      const result = contexts.slice();
      if (native) result.splice(userIndex, 1);
      const index = result.findIndex((c) => c?.name === IDENTITY);
      let replace = false;
      if (settings.mode === "replace-lead" && isLead(result[index])) {
        try {
          // rc.2 resolves registered providers again immediately before dispatch.
          guardResult(
            context?.agent?.loopCtx?.systemPrompt ?? ctx.systemPrompt,
            "refreshContext",
            omitLead,
            owners,
          );
          replace = true;
        } catch {
          /* A read-only service can still accept an additional context. */
        }
      }
      const first = replace && settings.sessionInfoAfterPrompt === true;
      if (first) {
        try {
          guardResult(
            context?.agent?.runtimeContext,
            "project",
            splitFirstReminder,
            owners,
          );
        } catch {
          // Older or read-only hosts can still put the session facts second.
        }
      }
      const entry = {
        name: replace ? REPLACE : USER,
        text: settings.text,
        interpolate: false,
      };
      if (first) result.unshift({ ...entry, name: FIRST });
      else if (index < 0) result.push(entry);
      else result.splice(replace ? index : index + 1, 0, entry);
      const updated = { ...assembly, contexts: result };
      return replace ? omitLead(updated) : updated;
    },
    { global: true, prepend: true },
  );

  ctx.effect(() => () => {
    active = false;
    if (typeof dispose === "function") dispose();
    for (const ref of owners) {
      const slot = ref.deref();
      if (!slot) continue;
      slot.owners.delete(owners);
      if (!slot.owners.size) slot.restore();
    }
    owners.clear();
  });
}
