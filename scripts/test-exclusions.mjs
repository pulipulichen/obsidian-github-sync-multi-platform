// Integration checks against the real sync code and an in-memory Vault/GitHub.
import assert from "node:assert/strict";
import { build } from "esbuild";

const db = new Map(), requests = [], notices = [];
let serial = 0, failGet = null, failIgnorePut = false, afterJournalPut = null;
const originalConsoleError = console.error;
console.error = (...args) => originalConsoleError(...args.map(value => value instanceof Error ? value.message : value));
globalThis.__notices = notices;
const response = (status, json = {}) => ({ status, json, text: JSON.stringify(json) });
const putRemote = (path, content) => {
  const sha = `sha-${++serial}`;
  db.set(path, { sha, content: Buffer.from(content).toString("base64") });
  return sha;
};
const remoteText = path => Buffer.from(db.get(path).content, "base64").toString();
globalThis.__request = async ({ url, method = "GET", body }) => {
  const pathname = new URL(url).pathname;
  if (pathname.endsWith("/git/trees/main")) {
    requests.push([method, "TREE"]);
    return response(200, { truncated: false, tree: [...db].map(([path, item]) => ({
      type: "blob", path, sha: item.sha, size: Buffer.from(item.content, "base64").length,
    })) });
  }
  const path = pathname.split("/contents/")[1].split("/").map(decodeURIComponent).join("/");
  requests.push([method, path]);
  if (method === "GET" && failGet === path) return response(500, { error: "simulated failure" });
  const current = db.get(path);
  if (method === "GET") return current
    ? response(200, { path, sha: current.sha, content: current.content, size: Buffer.from(current.content, "base64").length })
    : response(404);
  const input = JSON.parse(body);
  if (method === "PUT") {
    if (failIgnorePut && path === ".gitignore") return response(409, { message: "concurrent edit" });
    if (current?.sha !== input.sha) return response(409, { message: "SHA mismatch" });
    const sha = `sha-${++serial}`;
    db.set(path, { sha, content: input.content });
    if (path === ".github-sync-deletions.json" && afterJournalPut) {
      const hook = afterJournalPut;
      afterJournalPut = null;
      hook();
    }
    return response(current ? 200 : 201, { content: { sha } });
  }
  if (method === "DELETE") {
    if (!current) return response(404);
    if (current.sha !== input.sha) return response(409);
    db.delete(path);
    return response(200);
  }
  throw Error(`Unexpected request: ${method} ${path}`);
};

const bundle = await build({
  stdin: { contents: 'export { GitHubClient, REMOTE_DELETIONS_FILE } from "./src/lib/github-api.ts"; export { prepareExclusions } from "./src/lib/exclusions.ts"; export { syncAllFilesImpl, overrideRemoteAllFilesImpl } from "./src/lib/fs.ts"; export { TFile } from "obsidian";', resolveDir: process.cwd(), loader: "ts" },
  platform: "node", format: "esm", bundle: true, write: false,
  plugins: [{ name: "obsidian-double", setup(tool) {
    tool.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
    tool.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ loader: "js", contents: 'export class TAbstractFile {} export class TFile extends TAbstractFile {} export class Notice { constructor(message) { globalThis.__notices.push(message); } } export const moment = () => ({ format: () => "" }); export const requestUrl = (...args) => globalThis.__request(...args);' }));
  } }],
});
const { GitHubClient, REMOTE_DELETIONS_FILE, prepareExclusions, syncAllFilesImpl, overrideRemoteAllFilesImpl, TFile } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const client = () => new GitHubClient({ owner: "test", repo: "notes", branch: "main", token: "test" });
function fixture() {
  const data = new Map(), files = new Map(), folders = new Set(), trashed = [];
  let readHook = null, failLocal = false;
  const write = (path, content, visible = !path.split("/").some(part => part.startsWith("."))) => {
    const text = typeof content === "string" ? content : Buffer.from(content).toString();
    data.set(path, text);
    if (visible) {
      let file = files.get(path);
      if (!file) {
        file = Object.assign(new TFile(), { path, extension: path.split(".").pop(), stat: {} });
        files.set(path, file);
      }
      file.stat = { size: Buffer.byteLength(text), mtime: (file.stat.mtime || 0) + 1 };
    }
  };
  const adapter = {
    exists: async path => { if (failLocal) throw Error("read failed"); return data.has(path) || folders.has(path); },
    read: async path => { if (failLocal) throw Error("read failed"); return data.get(path); },
    write: async (path, content) => write(path, content),
    process: async (path, fn) => { const result = fn(data.get(path)); write(path, result); return result; },
    mkdir: async path => { folders.add(path); },
  };
  const vault = {
    adapter, configDir: ".obsidian",
    getFiles: () => [...files.values()],
    getAbstractFileByPath: path => files.get(path) ?? null,
    read: async file => { if (readHook) await readHook(file); return data.get(file.path); },
    readBinary: async file => Uint8Array.from(Buffer.from(data.get(file.path))).buffer,
    createFolder: async path => { folders.add(path); },
    create: async (path, value) => write(path, value),
    modify: async (file, value) => write(file.path, value),
    createBinary: async (path, value) => write(path, value),
    modifyBinary: async (file, value) => write(file.path, value),
    trash: async file => { trashed.push(file.path); files.delete(file.path); data.delete(file.path); },
  };
  const plugin = {
    githubClient: client(), app: { vault },
    settings: { syncEnabled: true, syncLargeFiles: false, excludedPatterns: "", useGitignore: false, gitignorePath: ".gitignore" },
    syncData: { files: {}, pendingDeletes: {} },
    localCreations: new Set(), remoteDeletionPaths: new Set(), ignoredFiles: new Set(),
    isWatchEnabled: true, isSyncInProgress: false, deletionFlushPromise: null,
    disableWatch() {}, enableWatch() {}, addIgnoredFile() {}, removeIgnoredFile() {},
    async saveSyncData() {}, async updateStats() {},
  };
  return { plugin, data, files, trashed, write, setReadHook: hook => { readHook = hook; }, setFailLocal: value => { failLocal = value; } };
}
const reset = () => { db.clear(); requests.length = 0; notices.length = 0; failGet = null; failIgnorePut = false; afterJournalPut = null; };

// Both independent sources support Git syntax and nested ignore file scope.
reset();
const scope = fixture();
scope.plugin.settings = { ...scope.plugin.settings, useGitignore: true, gitignorePath: "sub/.gitignore", excludedPatterns: "*.pdf\n!allow.pdf\n!secret.md" };
scope.write("sub/.gitignore", "# comment\n*.tmp\n!keep.tmp\n/root.md\n**/cache/*.bak\nsecret.md\n!blocked.pdf\n", false);
const rules = await prepareExclusions(scope.plugin);
assert(rules.isExcluded("dir/a.pdf"));
assert(!rules.isExcluded("allow.pdf"));
assert(rules.isExcluded("sub/blocked.pdf"), "shared negation must not override manual exclusion");
assert(rules.isExcluded("sub/secret.md"), "manual negation must not override shared exclusion");
assert(rules.isExcluded("sub/a.tmp") && !rules.isExcluded("sub/keep.tmp"));
assert(rules.isExcluded("sub/root.md") && !rules.isExcluded("sub/deep/root.md"));
assert(rules.isExcluded("sub/a/cache/x.bak") && !rules.isExcluded("a/cache/x.bak"));
assert(db.has("sub/.gitignore"), "local-only rules should be shared");

// A new device must obtain hidden rules before processing any other file.
reset();
putRemote(".gitignore", "*.secret\n!public.secret\n");
putRemote("private.secret", "private");
putRemote("public.secret", "public");
const newDevice = fixture();
newDevice.plugin.settings.useGitignore = true;
newDevice.write("local.md", "local note");
await syncAllFilesImpl(newDevice.plugin);
assert.equal(newDevice.data.get(".gitignore"), "*.secret\n!public.secret\n");
assert(!newDevice.data.has("private.secret"));
assert.equal(newDevice.data.get("public.secret"), "public");
assert(db.has("local.md"));
assert(requests.findIndex(([m, p]) => m === "GET" && p === ".gitignore") < requests.findIndex(([, p]) => p === "TREE"));

// Local-only and remote-only edits are exchanged using the last common copy.
reset();
const shared = fixture();
shared.plugin.settings.useGitignore = true;
shared.write(".gitignore", "*.tmp\n", false);
await syncAllFilesImpl(shared.plugin);
assert.equal(remoteText(".gitignore"), "*.tmp\n");
shared.write(".gitignore", "*.tmp\n*.pdf\n", false);
await syncAllFilesImpl(shared.plugin);
assert.equal(remoteText(".gitignore"), "*.tmp\n*.pdf\n");
putRemote(".gitignore", "*.tmp\n*.pdf\n*.secret\n");
await syncAllFilesImpl(shared.plugin);
assert.equal(shared.data.get(".gitignore"), "*.tmp\n*.pdf\n*.secret\n");
shared.write(".gitignore", "local edit\n", false);
putRemote(".gitignore", "remote edit\n");
shared.write("ordinary.md", "must remain local");
await syncAllFilesImpl(shared.plugin);
assert.equal(shared.data.get(".gitignore"), "local edit\n");
assert.equal(remoteText(".gitignore"), "remote edit\n");
assert(!db.has("ordinary.md"));

reset();
const race = fixture();
race.plugin.settings.useGitignore = true;
race.write(".gitignore", "*.tmp\n", false);
race.write("ordinary.md", "must remain local");
failIgnorePut = true;
await syncAllFilesImpl(race.plugin);
assert(!db.has("ordinary.md") && !db.has(".gitignore"));
assert.equal(race.data.get(".gitignore"), "*.tmp\n");

// Missing rule files are reported without blocking manual exclusions.
reset();
const missing = fixture();
missing.plugin.settings.useGitignore = true;
missing.plugin.settings.excludedPatterns = "secret.md";
missing.write("secret.md", "local only");
missing.write("allowed.md", "sync me");
await syncAllFilesImpl(missing.plugin);
assert(!db.has("secret.md") && db.has("allowed.md"));
assert(notices.some(message => /No ignore file found/i.test(message)));

// Existing tombstones and pending deletions cannot touch excluded paths.
reset();
const protectedFile = fixture();
protectedFile.write("private.md", "same");
const protectedSha = putRemote("private.md", "same");
await protectedFile.plugin.githubClient.updateRemoteDeletions(["private.md"]);
protectedFile.plugin.syncData.files["private.md"] = { sha: protectedSha, lastSync: 1 };
protectedFile.plugin.syncData.pendingDeletes["private.md"] = 1;
protectedFile.plugin.settings.excludedPatterns = "private.md";
await syncAllFilesImpl(protectedFile.plugin);
assert(db.has("private.md") && protectedFile.data.has("private.md"));
assert.deepEqual(protectedFile.trashed, []);
assert(Object.hasOwn(await protectedFile.plugin.githubClient.getRemoteDeletions(), "private.md"));
await overrideRemoteAllFilesImpl(protectedFile.plugin);
assert(db.has("private.md") && Object.hasOwn(await protectedFile.plugin.githubClient.getRemoteDeletions(), "private.md"));
protectedFile.plugin.settings.excludedPatterns = "";
await syncAllFilesImpl(protectedFile.plugin);
assert(db.has("private.md") && protectedFile.data.has("private.md"));
assert(!Object.hasOwn(await protectedFile.plugin.githubClient.getRemoteDeletions(), "private.md"));
assert(!protectedFile.plugin.syncData.excludedPaths["private.md"]);

// Different copies stay protected even on subsequent sync and overwrite runs.
reset();
const diverged = fixture();
diverged.write("private.md", "local version");
putRemote("private.md", "remote version");
diverged.plugin.settings.excludedPatterns = "private.md";
await syncAllFilesImpl(diverged.plugin);
diverged.plugin.settings.excludedPatterns = "";
await syncAllFilesImpl(diverged.plugin);
await syncAllFilesImpl(diverged.plugin);
await overrideRemoteAllFilesImpl(diverged.plugin);
assert.equal(diverged.data.get("private.md"), "local version");
assert.equal(remoteText("private.md"), "remote version");
diverged.write("private.md", "remote version");
await syncAllFilesImpl(diverged.plugin);
assert(!diverged.plugin.syncData.excludedPaths["private.md"]);

// Divergent rule files or read errors fail closed for every sync mode.
reset();
const conflict = fixture();
conflict.plugin.settings.useGitignore = true;
conflict.write(".gitignore", "local\n", false);
conflict.write("ordinary.md", "must not upload");
putRemote(".gitignore", "remote\n");
await syncAllFilesImpl(conflict.plugin);
await overrideRemoteAllFilesImpl(conflict.plugin);
assert.equal(conflict.data.get(".gitignore"), "local\n");
assert.equal(remoteText(".gitignore"), "remote\n");
assert(!db.has("ordinary.md"));
assert(notices.some(message => /conflict/i.test(message)));
conflict.setFailLocal(true);
await syncAllFilesImpl(conflict.plugin);
assert(!db.has("ordinary.md"));
conflict.setFailLocal(false);
failGet = ".gitignore";
await syncAllFilesImpl(conflict.plugin);
assert(!db.has("ordinary.md"));

// If a rule file changes mid-run, no later file mutation may proceed.
reset();
const changing = fixture();
changing.plugin.settings.useGitignore = true;
changing.write(".gitignore", "old-rule\n", false);
putRemote(".gitignore", "old-rule\n");
changing.write("ordinary.md", "content");
changing.setReadHook(() => { changing.write(".gitignore", "*.md\n", false); });
await syncAllFilesImpl(changing.plugin);
assert(!db.has("ordinary.md"));
assert(notices.some(message => /changed during sync/i.test(message)));

// If exclusions change after a deletion is journaled, roll back new tombstones.
reset();
const interruptedDelete = fixture();
interruptedDelete.plugin.settings.useGitignore = true;
interruptedDelete.write(".gitignore", "*.tmp\n", false);
putRemote(".gitignore", "*.tmp\n");
const deletedSha = putRemote("deleted.md", "keep on GitHub");
interruptedDelete.plugin.syncData.files["deleted.md"] = { sha: deletedSha, lastSync: 1 };
interruptedDelete.plugin.syncData.pendingDeletes["deleted.md"] = 1;
afterJournalPut = () => interruptedDelete.write(".gitignore", "deleted.md\n", false);
await syncAllFilesImpl(interruptedDelete.plugin);
assert(db.has("deleted.md"));
assert(!Object.hasOwn(await interruptedDelete.plugin.githubClient.getRemoteDeletions(), "deleted.md"));

// An explicit exclusion of the rule file is honored and disclosed.
reset();
const selfExcluded = fixture();
selfExcluded.plugin.settings.useGitignore = true;
selfExcluded.write(".gitignore", "*.gitignore\n*.secret\n", false);
selfExcluded.write("private.secret", "private");
await syncAllFilesImpl(selfExcluded.plugin);
assert(!db.has(".gitignore") && !db.has("private.secret"));
assert(notices.some(message => /cannot be shared/i.test(message)));

console.error = originalConsoleError;
console.log("Exclusion, shared rules, conflict, and deletion regression checks passed.");
