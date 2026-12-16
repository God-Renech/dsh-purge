// User-role reminders are independent of prompt-inject.md and its defaults.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { atomicWriteSync } from "./atomic-files.js";
import { assertWithinRoots } from "./checked-path.js";
import { fileRevision } from "./file-revision.mjs";

export const DEFAULT_USER_PROMPT =
  "请用我提问时使用的语言回答。先给出结论，再说明必要的依据和步骤。有不确定的地方请明确标注。";
export const USER_PROMPT_LIMIT = 65536;
const defaults = Object.freeze({
  enabled: false,
  mode: "append",
  sessionInfoAfterPrompt: false,
  text: DEFAULT_USER_PROMPT,
});
const invalid = () =>
  Object.assign(new Error("User 提示词设置无效，请检查开关、模式和正文。"), {
    code: "USER_PROMPT_INVALID",
  });

function validated(value) {
  if (
    !value ||
    typeof value.enabled !== "boolean" ||
    !["append", "replace-lead"].includes(value.mode) ||
    (value.sessionInfoAfterPrompt !== undefined &&
      typeof value.sessionInfoAfterPrompt !== "boolean") ||
    typeof value.text !== "string" ||
    value.text.length > USER_PROMPT_LIMIT ||
    !value.text.trim() ||
    value.text.includes("\0")
  )
    throw invalid();
  return {
    enabled: value.enabled,
    mode: value.mode,
    sessionInfoAfterPrompt: value.sessionInfoAfterPrompt ?? false,
    text: value.text,
  };
}

function settingsFile(home) {
  if (!home || !path.isAbsolute(home))
    throw new Error("无法定位 DSH 数据目录。");
  return path.join(home, "dsh-purge", "user-prompt.json");
}

// The revision only covers this editor. A stale tab must not overwrite a newer edit.
let cache;
export function readUserPrompt(home) {
  const file = settingsFile(home);
  const revision = fileRevision(file);
  if (!revision) {
    cache = undefined;
    return { ...defaults, revision: "new" };
  }
  if (cache?.file === file && cache.revision === revision)
    return { ...cache.value };
  assertWithinRoots(file, [home]);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 512 * 1024) throw invalid();
  const raw = fs.readFileSync(file, "utf8");
  let saved;
  try {
    saved = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw invalid();
  }
  const value = {
    ...validated(saved),
    revision: createHash("sha256").update(raw).digest("hex"),
  };
  cache = { file, revision, value };
  return { ...value };
}

export function saveUserPrompt(home, body) {
  const file = settingsFile(home);
  const value = validated(body);
  if (typeof body.revision !== "string") throw invalid();
  function checkRevision() {
    assertWithinRoots(file, [home]);
    const current = readUserPrompt(home);
    if (current.revision !== body.revision) {
      throw Object.assign(
        new Error("User 提示词已在别处修改。请先复制草稿，再重新读取。"),
        { code: "USER_PROMPT_CONFLICT" },
      );
    }
    return current;
  }
  const current = checkRevision();
  // An older panel can still edit the text without resetting the new option.
  if (body.sessionInfoAfterPrompt === undefined)
    value.sessionInfoAfterPrompt = current.sessionInfoAfterPrompt;
  atomicWriteSync(file, JSON.stringify(value, null, 2) + "\n", "utf8", {
    exactMode: 0o600,
    directoryMode: 0o700,
    durable: true,
    beforeRename: checkRevision,
  });
  cache = undefined;
  return readUserPrompt(home);
}
