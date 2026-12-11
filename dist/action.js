"use strict";

// src/action.ts
var import_node_crypto = require("node:crypto");
var import_node_fs = require("node:fs");

// src/git.ts
var import_node_child_process = require("node:child_process");
function git(cwd, args, context) {
  return new Promise((resolve, reject) => {
    const child = (0, import_node_child_process.spawn)("git", ["--no-pager", "--no-lazy-fetch", ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => {
      const detail = error.code === "ENOENT" ? "Ensure Git 2.45+ is on PATH and the working directory exists." : error.message;
      reject(new Error(context + " " + detail));
    });
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString("utf8"));
        return;
      }
      const detail = Buffer.concat(stderr).toString("utf8").trim() || "Git exited with " + (signal ?? code) + ".";
      reject(new Error(context + " " + detail));
    });
  });
}
var oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
async function resolveCommit(cwd, endpoint, revision) {
  const context = "Cannot resolve " + endpoint + " revision " + JSON.stringify(revision) + " to a local commit. Check the ref and fetch missing refs or tags before retrying.";
  const verify = ["rev-parse", "--verify", "--end-of-options"];
  let expression = revision;
  if (revision.includes(":")) {
    expression = (await git(cwd, [...verify, revision], context)).trim();
    if (!oidPattern.test(expression)) throw new Error(context);
  }
  const oid = (await git(cwd, [...verify, expression + "^{commit}"], context)).trim();
  if (!oidPattern.test(oid)) throw new Error(context);
  return oid;
}
async function readHistory(cwd, fromRef, toRef) {
  const location = await git(
    cwd,
    ["rev-parse", "--show-toplevel"],
    "Cannot find the Git worktree. Run inside a checkout using Git 2.45 or later."
  );
  const root = location.replace(/\n$/, "");
  const shallow = await git(
    root,
    ["rev-parse", "--is-shallow-repository"],
    "Cannot determine whether the Git checkout has full history."
  );
  if (shallow.trim() === "true") {
    throw new Error("Shallow checkout. Run git fetch --unshallow --tags, or use fetch-depth: 0 in actions/checkout.");
  }
  const from = await resolveCommit(cwd, "from", fromRef);
  const to = await resolveCommit(cwd, "to", toRef);
  const records = await git(root, [
    "log",
    "-z",
    "--no-merges",
    "--no-show-signature",
    "--no-notes",
    "--no-decorate",
    "--no-color",
    "--no-patch",
    "--no-follow",
    "--encoding=UTF-8",
    "--format=%H%x00%ct%x00%s%x00%b",
    from + ".." + to,
    "--"
  ], "Cannot read Git history for " + from + ".." + to + ".");
  const fields = records.split("\0");
  const terminator = fields.pop();
  if (terminator !== "" || fields.length % 4 !== 0) {
    throw new Error("Git returned an unexpected commit record for " + from + ".." + to + ".");
  }
  const commits = [];
  for (let index = 0; index < fields.length; index += 4) {
    const [oid, timestamp, subject, body] = fields.slice(index, index + 4);
    commits.push({ oid, timestamp: BigInt(timestamp), subject, body });
  }
  return { root, from, to, commits };
}

// src/core.ts
var groups = {
  breaking: "Breaking Changes",
  feat: "Features",
  fix: "Fixes",
  perf: "Performance",
  other: "Other Changes"
};
function breakingFooters(body) {
  const lines = body.trimEnd().split(/\r?\n/);
  const finalParagraph = lines.slice(lines.findLastIndex((line) => line.trim() === "") + 1);
  const breaking = /^(?:BREAKING CHANGE|BREAKING-CHANGE):[^\S\r\n]+(\S[\s\S]*)$/;
  const trailer = /^[A-Za-z0-9-]+(?:: | #)/;
  if (!breaking.test(finalParagraph[0] ?? "") && !trailer.test(finalParagraph[0] ?? "")) return [];
  const descriptions = [];
  let current;
  for (const line of finalParagraph) {
    const match = breaking.exec(line);
    if (match) {
      current = [match[1]];
      descriptions.push(current);
    } else if (trailer.test(line)) {
      current = void 0;
    } else if (current) {
      current.push(line);
    }
  }
  return descriptions.map((description) => description.join(" ").trim().replace(/\s+/g, " "));
}
function classify(commit) {
  const subject = commit.subject.trim();
  const header = /^([A-Za-z][A-Za-z0-9-]*)(?:\(([^()]+)\))?(!)?:[^\S\r\n]+(\S[\s\S]*)$/u.exec(subject);
  const footers = breakingFooters(commit.body);
  const scope = header?.[2];
  if (footers.length) return { group: "breaking", description: footers.join(" / "), scope };
  if (header?.[3]) return { group: "breaking", description: header[4], scope };
  const type = header?.[1].toLowerCase();
  const group = type === "feat" || type === "fix" || type === "perf" ? type : "other";
  return { group, scope, description: (header?.[4] ?? subject) || "(no subject)" };
}
function escapeMarkdown(value) {
  return value.replace(/[\r\n]+/g, " ").replace(/[&<>@]|:(?=\/\/)/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    ":": "&#58;",
    "@": "&#64;"
  })[character]).replace(/[\\`*_{}\[\]#|~]/g, "\\$&").replace(/^([-+]|\d{1,9}[.)])(?=[ \t]|$)/, (prefix) => prefix.replace(/[-+.)]/, "\\$&")).replace(/\bwww\./gi, (prefix) => prefix.replace(".", "&#46;"));
}
function newestFirst(left, right) {
  if (left.timestamp !== right.timestamp) return left.timestamp > right.timestamp ? -1 : 1;
  return left.oid < right.oid ? -1 : left.oid > right.oid ? 1 : 0;
}
async function generateNotes(cwd, fromRef, toRef, version) {
  const { root, from, to, commits } = await readHistory(cwd, fromRef, toRef);
  const bullets = { breaking: [], feat: [], fix: [], perf: [], other: [] };
  for (const commit of commits.sort(newestFirst)) {
    const { group, description, scope } = classify(commit);
    const prefix = scope === void 0 ? "" : "**" + escapeMarkdown(scope) + ":** ";
    bullets[group].push("- " + prefix + escapeMarkdown(description) + " (" + commit.oid.slice(0, 12) + ")");
  }
  const sections = Object.keys(groups).filter((group) => bullets[group].length).map((group) => "### " + groups[group] + "\n\n" + bullets[group].join("\n"));
  const heading = version === void 0 ? "## Unreleased" : "## [" + version + "]";
  const markdown = heading + "\n\n" + (sections.join("\n\n") || "No changes.") + "\n";
  return { root, from, to, markdown, empty: commits.length === 0 };
}

// src/action.ts
async function main() {
  const from = process.env.INPUT_FROM;
  const to = process.env.INPUT_TO;
  const workspace = process.env.GITHUB_WORKSPACE;
  const output = process.env.GITHUB_OUTPUT;
  if (!from?.trim()) throw new Error("Missing required input: from.");
  if (!to?.trim()) throw new Error("Missing required input: to.");
  if (!workspace) throw new Error("GITHUB_WORKSPACE is required.");
  if (!output) throw new Error("GITHUB_OUTPUT is required.");
  const { markdown } = await generateNotes(workspace, from, to);
  const lines = new Set(markdown.split(/\r?\n/));
  let delimiter;
  do {
    delimiter = "changelog_forge_" + (0, import_node_crypto.randomUUID)();
  } while (lines.has(delimiter));
  (0, import_node_fs.appendFileSync)(output, "markdown<<" + delimiter + "\n" + markdown + "\n" + delimiter + "\n", "utf8");
}
main().catch((error) => {
  const message = error.message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  process.stdout.write("::error::" + message + "\n");
  process.exitCode = 1;
});
