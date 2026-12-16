import { h, useEffect, useState } from "../shared/react.js";
import { useT } from "../shared/locale.js";
import { apiJson } from "../api/client.js";
import { Btn, noticeNode } from "./primitives.js";

const USER_PROMPT_PATH = "/dsh-purge/user-prompt";

function checkedUserPrompt(result, t) {
  const s = result?.settings;
  if (
    result?.ok !== true ||
    typeof s?.enabled !== "boolean" ||
    !["append", "replace-lead"].includes(s.mode) ||
    (s.sessionInfoAfterPrompt !== undefined &&
      typeof s.sessionInfoAfterPrompt !== "boolean") ||
    typeof s.text !== "string" ||
    typeof s.revision !== "string" ||
    typeof result.defaultText !== "string" ||
    !Number.isInteger(result.limit) ||
    result.limit < 1
  )
    throw new Error(t("userPrompt.invalid"));
  return result;
}

export function UserPrompt() {
  const t = useT();
  const [saved, setSaved] = useState(null);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState(null);

  function accept(data) {
    setSaved(data);
    setDraft(data.settings);
  }

  useEffect(() => {
    let active = true;
    setBusy(true);
    setNotice(null);
    apiJson(USER_PROMPT_PATH)
      .then((result) => {
        if (active) accept(checkedUserPrompt(result, t));
      })
      .catch((error) => {
        if (active) setNotice({ kind: "error", text: error.message });
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [attempt]);

  const dirty =
    draft &&
    ["enabled", "text", "mode", "sessionInfoAfterPrompt"].some(
      (key) => draft[key] !== saved.settings[key],
    );
  function update(patch) {
    setDraft((d) => ({ ...d, ...patch }));
    if (!notice?.conflict) setNotice(null);
  }
  function reload() {
    if (!dirty || window.confirm(t("userPrompt.discard")))
      setAttempt((n) => n + 1);
  }
  async function save() {
    if (busy || !dirty || !draft.text.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await apiJson(USER_PROMPT_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(draft),
      });
      accept(checkedUserPrompt(result, t));
      setNotice({ kind: "ok", text: t("userPrompt.saved") });
    } catch (error) {
      setNotice({
        kind: "error",
        text: error.message,
        conflict: error.status === 409,
      });
    } finally {
      setBusy(false);
    }
  }

  return h(
    "section",
    { className: "dshpp-panel", "aria-label": t("userPrompt.title") },
    h("h3", null, t("userPrompt.title")),
    draft
      ? h(
          "div",
          { className: "dshpp-panel" },
          h(
            "label",
            { className: "dshpp-setting-row" },
            t("userPrompt.enabled"),
            h("input", {
              type: "checkbox",
              role: "switch",
              checked: draft.enabled,
              disabled: busy,
              onChange: (e) => update({ enabled: e.target.checked }),
            }),
          ),
          h("p", { className: "dshpp-hint" }, t("userPrompt.hint")),
          h(
            "label",
            { className: "dshpp-row" },
            t("userPrompt.position"),
            h(
              "select",
              {
                "aria-label": t("userPrompt.position"),
                value: draft.mode,
                disabled: busy,
                onChange: (e) => update({ mode: e.target.value }),
              },
              h("option", { value: "append" }, t("userPrompt.append")),
              h("option", { value: "replace-lead" }, t("userPrompt.replace")),
            ),
          ),
          draft.mode === "replace-lead" &&
            h("p", { className: "dshpp-hint" }, t("userPrompt.replaceHint")),
          draft.mode === "replace-lead" &&
            draft.sessionInfoAfterPrompt !== undefined &&
            h(
              "label",
              { className: "dshpp-setting-row" },
              t("userPrompt.sessionAfter"),
              h("input", {
                type: "checkbox",
                role: "switch",
                checked: draft.sessionInfoAfterPrompt,
                disabled: busy,
                onChange: (e) =>
                  update({ sessionInfoAfterPrompt: e.target.checked }),
              }),
            ),
          draft.mode === "replace-lead" &&
            draft.sessionInfoAfterPrompt &&
            h(
              "p",
              { className: "dshpp-hint" },
              t("userPrompt.sessionAfterHint"),
            ),
          h("textarea", {
            className: "dshpp-area",
            "aria-label": t("userPrompt.text"),
            value: draft.text,
            rows: 5,
            style: { minHeight: 112 },
            spellCheck: false,
            disabled: busy,
            maxLength: saved.limit,
            onChange: (e) => update({ text: e.target.value }),
          }),
          h(
            "div",
            { className: "dshpp-row" },
            h(
              Btn,
              {
                kind: "primary",
                disabled:
                  busy || !dirty || !draft.text.trim() || notice?.conflict,
                onClick: save,
              },
              t("userPrompt.save"),
            ),
            h(
              Btn,
              {
                disabled: busy || draft.text === saved.defaultText,
                onClick: () => update({ text: saved.defaultText }),
              },
              t("userPrompt.reset"),
            ),
            dirty &&
              !notice?.conflict &&
              h(
                Btn,
                {
                  disabled: busy,
                  onClick: () => {
                    setDraft(saved.settings);
                    setNotice(null);
                  },
                },
                t("userPrompt.undo"),
              ),
            h(
              "span",
              { className: "dshpp-hint" },
              draft.text.length + " / " + saved.limit,
            ),
          ),
          dirty &&
            !notice &&
            h(
              "p",
              { className: "dshpp-hint", role: "status" },
              t(draft.text.trim() ? "userPrompt.dirty" : "userPrompt.empty"),
            ),
        )
      : busy && h("p", { role: "status" }, t("inject.loading")),
    notice &&
      h(
        "div",
        {
          className: "dshpp-row",
          role: notice.kind === "error" ? "alert" : "status",
        },
        noticeNode(notice),
        (!draft || notice.conflict) &&
          h(Btn, { disabled: busy, onClick: reload }, t("userPrompt.reload")),
      ),
  );
}
