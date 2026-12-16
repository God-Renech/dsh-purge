// DSH renders runtime contexts into a user-role reminder after the typed message.
// Only touch the named context. Never scan chat text for reminder-like strings.
const USER = "dsh-purge:user";
const REPLACE = "dsh-purge:user:replace-lead";
const IDENTITY = "subagent:identity";
const LEAD = /^You are the root agent\. Your name is "lead"\.(?=\s|$)/;
const REFRESH = Symbol.for("dsh-purge.user-reminder.refresh");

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
  if (
    !Array.isArray(contexts) ||
    !contexts.some((item) => item?.name === REPLACE)
  )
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

// rc.2 re-resolves registered context providers immediately before dispatch.
// Bind only for replacement, share the binding across Cordis proxies/reloads,
// and restore the exact original property after its last owner is disposed.
function guardRefresh(prompt, owners) {
  if (!prompt || typeof prompt.refreshContext !== "function") return true;
  const previous = Object.getOwnPropertyDescriptor(prompt, "refreshContext");
  let slot = previous?.value?.[REFRESH];
  if (!slot) {
    const original = prompt.refreshContext;
    function refreshContext(...args) {
      const result = Reflect.apply(original, this, args);
      return slot.owners.size ? omitLead(result) : result;
    }
    slot = {
      owners: new Set(),
      restore() {
        if (
          Object.getOwnPropertyDescriptor(prompt, "refreshContext")?.value !==
          refreshContext
        )
          return;
        if (previous) Object.defineProperty(prompt, "refreshContext", previous);
        else delete prompt.refreshContext;
      },
    };
    Object.defineProperty(refreshContext, REFRESH, { value: slot });
    Object.defineProperty(prompt, "refreshContext", {
      value: refreshContext,
      writable: true,
      configurable: true,
      enumerable: previous?.enumerable ?? false,
    });
  }
  slot.owners.add(owners);
  owners.add(slot);
  return true;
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
      if (
        !active ||
        !Array.isArray(contexts) ||
        contexts.some((c) => c?.name === REPLACE)
      )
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
          replace = guardRefresh(
            context?.agent?.loopCtx?.systemPrompt ?? ctx.systemPrompt,
            owners,
          );
        } catch {
          /* A read-only service can still accept an additional context. */
        }
      }
      const position = index < 0 ? result.length : index + (replace ? 0 : 1);
      result.splice(position, 0, {
        name: replace ? REPLACE : USER,
        text: settings.text,
        interpolate: false,
      });
      const updated = { ...assembly, contexts: result };
      return replace ? omitLead(updated) : updated;
    },
    { global: true, prepend: true },
  );

  ctx.effect(() => () => {
    active = false;
    if (typeof dispose === "function") dispose();
    for (const slot of owners) {
      slot.owners.delete(owners);
      if (!slot.owners.size) slot.restore();
    }
    owners.clear();
  });
}
