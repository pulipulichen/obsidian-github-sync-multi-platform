import ignore from "ignore";
import { Notice } from "obsidian";
import type FastSync from "../main";
import { REMOTE_DELETIONS_FILE } from "./github-api";

/** Settings and shared rules form one immutable snapshot for a sync run. */
export interface ExclusionRules {
  rulePath: string | null;
  isExcluded(path: string): boolean;
  assertCurrent(): Promise<void>;
}

export class ExclusionChangedError extends Error {}

function validateRulePath(value: string): string {
  const path = value.trim();
  if (!path || path.startsWith("/") || path.includes("\\") ||
      path.split("/").some(part => !part || part === "." || part === "..") ||
      /[\u0000-\u001f]/.test(path) || path === REMOTE_DELETIONS_FILE) {
    throw new Error("The ignore file must be a valid relative path inside the Vault.");
  }
  return path;
}

function ruleMatcher(manualText: string, sharedText: string, rulePath: string | null) {
  // Git patterns are case-sensitive by default. Each source is evaluated
  // independently, so a negation in one cannot cancel the other.
  const manual = ignore({ ignorecase: false }).add(manualText);
  const shared = ignore({ ignorecase: false }).add(sharedText);
  const parent = rulePath?.includes("/") ? rulePath.slice(0, rulePath.lastIndexOf("/") + 1) : "";
  return (path: string): boolean => {
    if (!path || !ignore.isPathValid(path)) return false;
    if (manual.ignores(path)) return true;
    if (!rulePath || (parent && !path.startsWith(parent))) return false;
    const relative = parent ? path.slice(parent.length) : path;
    return !!relative && ignore.isPathValid(relative) && shared.ignores(relative);
  };
}

async function readLocalRule(plugin: FastSync, path: string): Promise<string | null> {
  const adapter = plugin.app.vault.adapter;
  return await adapter.exists(path) ? await adapter.read(path) : null;
}

async function writeLocalRule(plugin: FastSync, path: string, previous: string | null, content: string): Promise<void> {
  const adapter = plugin.app.vault.adapter;
  if (await readLocalRule(plugin, path) !== previous) throw new ExclusionChangedError(`The local ignore file changed: ${path}`);
  const parts = path.split("/");
  parts.pop();
  let folder = "";
  for (const part of parts) {
    folder = folder ? `${folder}/${part}` : part;
    if (!await adapter.exists(folder)) await adapter.mkdir(folder);
  }
  if (previous !== null) {
    // process provides Obsidian's atomic read-modify-write operation.
    await adapter.process(path, current => {
      if (current !== previous) throw new ExclusionChangedError(`The local ignore file changed: ${path}`);
      return content;
    });
  } else {
    if (await adapter.exists(path)) throw new ExclusionChangedError(`The local ignore file appeared: ${path}`);
    // Vault.create atomically refuses to replace a file created after the
    // existence check, avoiding a silent overwrite on mobile as well.
    await plugin.app.vault.create(path, content);
  }
}

function decodeRule(content: string, size: number): string {
  if (!content && size > 0) throw new Error("GitHub did not return the complete ignore file.");
  const binary = atob(content.replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  if (bytes.length !== size) throw new Error("GitHub returned an incomplete ignore file.");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Synchronize the selected rule file before reading or changing ordinary files. */
export async function prepareExclusions(plugin: FastSync): Promise<ExclusionRules> {
  const manualText = plugin.settings.excludedPatterns || "";
  const enabled = !!plugin.settings.useGitignore;
  const configuredPath = plugin.settings.gitignorePath || ".gitignore";
  const rulePath = enabled ? validateRulePath(configuredPath) : null;
  let local: string | null = null;

  const assertSettings = () => {
    if ((plugin.settings.excludedPatterns || "") !== manualText ||
        !!plugin.settings.useGitignore !== enabled ||
        (plugin.settings.gitignorePath || ".gitignore") !== configuredPath) {
      throw new ExclusionChangedError("Exclusion settings changed; run sync again.");
    }
  };

  if (rulePath) {
    if (!plugin.githubClient) throw new Error("GitHub is not configured.");
    local = await readLocalRule(plugin, rulePath);
    const remote = await plugin.githubClient.getFile(rulePath);
    const remoteText = remote ? decodeRule(remote.content, remote.size) : null;
    assertSettings();

    const selfExcluded = ruleMatcher(manualText, local ?? remoteText ?? "", rulePath)(rulePath) ||
      (remoteText !== null && ruleMatcher(manualText, remoteText, rulePath)(rulePath));
    if (selfExcluded) {
      new Notice(`The ignore file ${rulePath} is excluded; it cannot be shared across devices.`);
      if (local !== null && remoteText !== null && local !== remoteText) {
        throw new Error(`Ignore file conflict: ${rulePath} differs locally and on GitHub. Resolve both copies before syncing.`);
      }
      if (local === null && remoteText !== null) {
        throw new Error(`The excluded ignore file ${rulePath} is unavailable locally; sync stopped.`);
      }
    } else if (local === null && remoteText === null) {
      delete plugin.syncData.ignoreFileState;
      if (!plugin.missingIgnoreNotice) {
        new Notice(`No ignore file found at ${rulePath}; local exclusion rules remain active.`);
        plugin.missingIgnoreNotice = true;
      }
    } else {
      plugin.missingIgnoreNotice = false;
      const previous = plugin.syncData.ignoreFileState?.path === rulePath
        ? plugin.syncData.ignoreFileState.content : undefined;
      if (local !== null && remoteText !== null && local !== remoteText) {
        if (previous !== undefined && remoteText === previous) {
          if (await readLocalRule(plugin, rulePath) !== local) throw new ExclusionChangedError(`The local ignore file changed: ${rulePath}`);
          assertSettings();
          await plugin.githubClient.putFileIfUnchanged(rulePath, local, remote!.sha);
        } else if (previous !== undefined && local === previous) {
          await writeLocalRule(plugin, rulePath, local, remoteText);
          local = remoteText;
        } else {
          throw new Error(`Ignore file conflict: ${rulePath} differs locally and on GitHub. Resolve both copies before syncing.`);
        }
      } else if (local !== null && remoteText === null) {
        if (previous !== undefined) throw new Error(`Ignore file conflict: ${rulePath} was removed from GitHub. Resolve it before syncing.`);
        if (await readLocalRule(plugin, rulePath) !== local) throw new ExclusionChangedError(`The local ignore file changed: ${rulePath}`);
        assertSettings();
        await plugin.githubClient.putFileIfUnchanged(rulePath, local);
      } else if (local === null && remoteText !== null) {
        if (previous !== undefined) throw new Error(`Ignore file conflict: ${rulePath} is missing locally. Resolve it before syncing.`);
        await writeLocalRule(plugin, rulePath, null, remoteText);
        local = remoteText;
      }
      assertSettings();
      if (local !== null) plugin.syncData.ignoreFileState = { path: rulePath, content: local };
    }
    // The rule file has its own reconciliation path, even if Obsidian does not index it.
    delete plugin.syncData.pendingDeletes[rulePath];
    plugin.localCreations.delete(rulePath);
    await plugin.saveSyncData();
  }

  const matches = ruleMatcher(manualText, local ?? "", rulePath);
  return {
    rulePath,
    isExcluded: matches,
    async assertCurrent() {
      assertSettings();
      if (rulePath) {
        let current: string | null;
        try { current = await readLocalRule(plugin, rulePath); }
        catch (error) { throw new ExclusionChangedError(`Cannot read ignore file ${rulePath}: ${(error as Error).message}`); }
        if (current !== local) throw new ExclusionChangedError(`The ignore file changed during sync: ${rulePath}. Run sync again.`);
      }
      assertSettings();
    },
  };
}
