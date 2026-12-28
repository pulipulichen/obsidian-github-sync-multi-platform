import { TFile, TAbstractFile, Notice, requestUrl } from "obsidian";

import { hashContent, dump } from "./helps";
import FastSync from "../main";
import { GitHubClient, GitHubTreeNode, REMOTE_DELETIONS_FILE } from "./github-api";
import { ExclusionChangedError, ExclusionRules, prepareExclusions } from "./exclusions";

const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const LARGE_FILE_MAX_SIZE = 100 * 1024 * 1024; // GitHub Contents API upper bound

const getMaxFileSize = (plugin: FastSync): number =>
  plugin.settings.syncLargeFiles ? LARGE_FILE_MAX_SIZE : DEFAULT_MAX_FILE_SIZE;

const isFileTooLarge = (size: number, plugin: FastSync): boolean =>
  size > getMaxFileSize(plugin);

const getMaxFileSizeLabel = (plugin: FastSync): string =>
  plugin.settings.syncLargeFiles ? "100MB" : "10MB";

/**
 * 核心修改逻辑，包含防抖和哈希校验
 */
export const NoteModify = function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false, createdLocally: boolean = false) {
  if (!(file instanceof TFile)) return;
  if (!plugin.isWatchEnabled && eventEnter) return;
  if (eventEnter && !plugin.settings.syncEnabled) return;
  if (plugin.ignoredFiles.has(file.path) && eventEnter) return;
  if (!plugin.githubClient) return;
  if (isInternalSyncPath(file.path, plugin)) return;
  if (createdLocally) plugin.localCreations.add(file.path);

  // Ordinary changes are read from the Vault at the next scheduled/manual sync.
  if (createdLocally) {
    delete plugin.syncData.pendingDeletes[file.path];
    void plugin.saveSyncData().catch(error => console.error("Cannot save local creation:", error));
  }
};

/** The dashboard's generated statistics file is not a Vault note. */
const isInternalSyncPath = (path: string, plugin: FastSync): boolean =>
  path === plugin.app.vault.configDir + "/sync-stats.json" ||
  path === REMOTE_DELETIONS_FILE;

const isExcludedPath = (path: string, rules: ExclusionRules): boolean =>
  path === rules.rulePath || rules.isExcluded(path);

function rememberExcluded(plugin: FastSync, path: string): void {
  plugin.syncData.excludedPaths ??= {};
  Object.defineProperty(plugin.syncData.excludedPaths, path, { value: true, writable: true, enumerable: true, configurable: true });
  delete plugin.syncData.pendingDeletes[path];
  plugin.localCreations.delete(path);
}

/** Re-included files are never interpreted as deletions using stale history. */
async function reconcileExclusions(
  plugin: FastSync, rules: ExclusionRules, remoteFiles: Map<string, string>,
  localFiles: Map<string, TFile>, remoteDeletions: Record<string, number>
): Promise<Set<string>> {
  plugin.syncData.excludedPaths ??= {};
  const paths = new Set([
    ...remoteFiles.keys(), ...localFiles.keys(), ...Object.keys(plugin.syncData.files),
    ...Object.keys(plugin.syncData.pendingDeletes), ...Object.keys(remoteDeletions),
    ...plugin.localCreations,
  ]);
  for (const path of paths) {
    if (!isInternalSyncPath(path, plugin) && isExcludedPath(path, rules)) rememberExcluded(plugin, path);
  }
  await rules.assertCurrent();
  await plugin.saveSyncData();

  const resumed = Object.keys(plugin.syncData.excludedPaths).filter(path => !isExcludedPath(path, rules));
  const deferred = new Set<string>();
  const staleTombstones = resumed.filter(path => Object.prototype.hasOwnProperty.call(remoteDeletions, path));
  if (staleTombstones.length) {
    await rules.assertCurrent();
    await plugin.githubClient.updateRemoteDeletions([], staleTombstones);
    staleTombstones.forEach(path => delete remoteDeletions[path]);
  }
  for (const path of resumed) {
    delete plugin.syncData.pendingDeletes[path];
    plugin.localCreations.delete(path);
    const local = localFiles.get(path);
    const remoteSha = remoteFiles.get(path);
    if (local && remoteSha) {
      // Both copies may have changed while excluded. Only resume automatically
      // if their bytes match; otherwise leave both intact for the user.
      const remote = await plugin.githubClient.getFile(path);
      if (!remote || remote.sha !== remoteSha) throw new Error(`Remote file changed during reconciliation: ${path}`);
      let remoteBytes: Uint8Array;
      if (!remote.content && remote.size > 0) {
        if (!remote.download_url) throw new Error(`Cannot compare both copies of ${path}`);
        const response = await requestUrl({ url: remote.download_url, headers: plugin.githubClient.headers });
        remoteBytes = new Uint8Array(response.arrayBuffer);
      } else {
        const binary = atob(remote.content.replace(/\s/g, ""));
        remoteBytes = Uint8Array.from(binary, char => char.charCodeAt(0));
      }
      const text = local.extension === "md" ? await plugin.app.vault.read(local) : null;
      const localBytes = text === null ? new Uint8Array(await plugin.app.vault.readBinary(local)) : new TextEncoder().encode(text);
      await rules.assertCurrent();
      if (localBytes.length !== remoteBytes.length || localBytes.some((byte, index) => byte !== remoteBytes[index])) {
        deferred.add(path);
        continue;
      }
      plugin.syncData.files[path] = { sha: remoteSha, lastSync: Date.now(), hash: text === null ? local.stat.size + "_" + local.stat.mtime : hashContent(text) };
    } else {
      delete plugin.syncData.files[path];
    }
    delete plugin.syncData.excludedPaths[path];
  }
  if (deferred.size) new Notice(`Sync preserved ${deferred.size} re-included file(s) with different local and remote contents. Make both copies identical to resume.`);
  return deferred;
}

/**
 * Keep deletion tombstones until GitHub confirms each delete. A remote edit
 * made since this device last synced is a conflict, never silently discarded.
 */
export async function flushPendingDeletes(
  plugin: FastSync,
  remoteFilesMap?: Map<string, string>,
  existingRules?: ExclusionRules,
  deferred: Set<string> = new Set()
): Promise<void> {
  if (!plugin.githubClient) return;
  // Single-flight: a folder's hundreds of delete events must not each run
  // their own snapshot loop and flood the GitHub Contents API.
  if (plugin.deletionFlushPromise) return plugin.deletionFlushPromise;

  const run = async (): Promise<void> => {
    const rules = existingRules ?? await prepareExclusions(plugin);
    const processed = new Set<string>();
    const failures: string[] = [];
    let conflicts = 0;

    // Continue with events arriving mid-flight, but do not retry a failed
    // tombstone indefinitely in the same flush.
    while (true) {
      await rules.assertCurrent();
      for (const path of Object.keys(plugin.syncData.pendingDeletes)) {
        if (isExcludedPath(path, rules)) rememberExcluded(plugin, path);
      }
      const pending = Object.keys(plugin.syncData.pendingDeletes)
        .filter(path => !processed.has(path) && !deferred.has(path));
      if (pending.length === 0) break;
      pending.forEach(path => processed.add(path));

      const journal = await plugin.githubClient.getRemoteDeletions();
      const candidates: string[] = [];

      // Validate remote SHAs BEFORE writing the shared deletion journal.
      // A remote edit must not be converted into an unconditional delete.
      for (const path of pending) {
        if (plugin.app.vault.getAbstractFileByPath(path) instanceof TFile ||
            isInternalSyncPath(path, plugin) || path === REMOTE_DELETIONS_FILE) {
          delete plugin.syncData.pendingDeletes[path];
          continue;
        }
        try {
          const remote = await plugin.githubClient.getFile(path);
          const knownSha = plugin.syncData.files[path]?.sha;
          if (remote && knownSha && remote.sha !== knownSha &&
              !Object.prototype.hasOwnProperty.call(journal, path)) {
            console.warn("Delete conflict: GitHub contains a newer copy:", path);
            conflicts++;
            continue;
          }
          candidates.push(path);
        } catch (error) {
          failures.push(path);
          console.error("Delete preflight failed for " + path, error);
        }
      }

      if (candidates.length === 0) continue;
      try {
        // Shared tombstones protect other devices with no local SHA cache.
        // One manifest update covers the entire batch.
        await rules.assertCurrent();
        await plugin.githubClient.updateRemoteDeletions(candidates);
      } catch (error) {
        if (error instanceof ExclusionChangedError) throw error;
        console.error("Failed to record remote deletions:", error);
        failures.push(...candidates);
        continue;
      }

      const completed = new Set<string>();
      for (const path of candidates) {
        try {
          await rules.assertCurrent();
          if (plugin.app.vault.getAbstractFileByPath(path) instanceof TFile) {
            // The user recreated it while the deletion was in flight.
            delete plugin.syncData.pendingDeletes[path];
            await plugin.githubClient.updateRemoteDeletions([], [path]);
            continue;
          }

          const remote = await plugin.githubClient.getFile(path);
          const knownSha = plugin.syncData.files[path]?.sha;
          if (remote && knownSha && remote.sha !== knownSha &&
              !Object.prototype.hasOwnProperty.call(journal, path)) {
            // A new edit appeared after preflight. Undo the tombstone.
            await plugin.githubClient.updateRemoteDeletions([], [path]);
            conflicts++;
            continue;
          }

          await rules.assertCurrent();
          if (remote) await plugin.githubClient.deleteFile(path, remote.sha);
          delete plugin.syncData.files[path];
          delete plugin.syncData.pendingDeletes[path];
          remoteFilesMap?.delete(path);
          completed.add(path);
          dump("Deleted " + path + " from GitHub (or already absent)");
        } catch (error) {
          if (error instanceof ExclusionChangedError) {
            // Do not leave newly created tombstones for untouched files when
            // the user changed exclusions halfway through the batch.
            const undo = candidates.filter(candidate => !completed.has(candidate) && !Object.prototype.hasOwnProperty.call(journal, candidate));
            if (undo.length) await plugin.githubClient.updateRemoteDeletions([], undo);
            throw error;
          }
          console.error("Delete failed for " + path + "; retained for retry:", error);
          failures.push(path);
          // If someone edited this file after our check, do not leave a
          // tombstone that would erase their newer content next sync.
          if ((error as Error).message?.includes("Delete conflict") &&
              !Object.prototype.hasOwnProperty.call(journal, path)) {
            try {
              await plugin.githubClient.updateRemoteDeletions([], [path]);
            } catch (rollbackError) {
              console.error("Cannot roll back conflicting tombstone for " + path, rollbackError);
            }
          }
        }
      }
    }

    await plugin.saveSyncData();
    if (failures.length || conflicts) {
      new Notice(`Deletion sync: ${failures.length} failed, ${conflicts} conflicted; will retry pending files later. See console for details.`);
    }
  };

  const task = run().finally(() => { plugin.deletionFlushPromise = null; });
  plugin.deletionFlushPromise = task;
  return task;
}


/**
 * A live delete is recorded even while a full sync has its watcher disabled.
 * Folder deletes queue every previously tracked descendant.
 */
export const NoteDelete = async function (
  file: TAbstractFile,
  plugin: FastSync,
  eventEnter: boolean = false
) {
  if (eventEnter && !plugin.isWatchEnabled && !plugin.isSyncInProgress) return;
  if (eventEnter && !plugin.settings.syncEnabled) return;
  if (!plugin.githubClient) return;

  const targets = file instanceof TFile
    ? [file.path]
    : [...Object.keys(plugin.syncData.files), ...Object.keys(plugin.syncData.pendingDeletes), ...plugin.localCreations]
        .filter(path => path.startsWith(file.path + "/"));

  let queued = false;
  for (const path of new Set(targets)) {
    if (isInternalSyncPath(path, plugin)) continue;
    // Only our own remote->local trash operations are excluded.
    if (eventEnter && plugin.remoteDeletionPaths.has(path)) continue;
    plugin.syncData.pendingDeletes[path] = Date.now();
    plugin.localCreations.delete(path);
    queued = true;
  }

  if (!queued) return;
  await plugin.saveSyncData();
  // Defer remote deletion until scheduled or manual sync.
};

export const NoteRename = async function (file: TAbstractFile, oldfile: string, plugin: FastSync, eventEnter: boolean = false) {
  if (eventEnter && (!plugin.isWatchEnabled || !plugin.settings.syncEnabled)) return;
  if (!plugin.githubClient || oldfile === file.path) return;
  if (file instanceof TFile) {
    if (isInternalSyncPath(file.path, plugin)) return;
    if (!isInternalSyncPath(oldfile, plugin)) plugin.syncData.pendingDeletes[oldfile] = Date.now();
    plugin.localCreations.delete(oldfile);
    plugin.localCreations.add(file.path);
    delete plugin.syncData.pendingDeletes[file.path];
  } else {
    for (const path of new Set([...Object.keys(plugin.syncData.files), ...plugin.localCreations])) {
      if (path.startsWith(oldfile + "/") && !isInternalSyncPath(path, plugin)) {
        plugin.syncData.pendingDeletes[path] = Date.now();
        plugin.localCreations.delete(path);
      }
    }
    for (const moved of plugin.app.vault.getFiles()) {
      if (moved.path.startsWith(file.path + "/") && !isInternalSyncPath(moved.path, plugin)) {
        plugin.localCreations.add(moved.path);
        delete plugin.syncData.pendingDeletes[moved.path];
      }
    }
  }
  await plugin.saveSyncData();
};

/**
 * 初始化与同步逻辑 (保持之前实现的 Full Sync, 稍作修改以适配 hash)
 */

export async function overrideRemoteAllFilesImpl(plugin: FastSync): Promise<void> {
  if (plugin.isSyncInProgress) {
    new Notice("Sync in progress...");
    return;
  }
  if (!plugin.githubClient) return;

  plugin.isSyncInProgress = true;
  plugin.disableWatch();
  
  try {
    const rules = await prepareExclusions(plugin);
    const allFiles = plugin.app.vault.getFiles();
    const known = new Set([...allFiles.map(file => file.path), ...Object.keys(plugin.syncData.files), ...Object.keys(plugin.syncData.pendingDeletes)]);
    for (const path of known) if (isExcludedPath(path, rules)) rememberExcluded(plugin, path);
    // A previously excluded path needs normal two-way reconciliation first.
    const files = allFiles.filter(file => !isExcludedPath(file.path, rules) && !plugin.syncData.excludedPaths?.[file.path]);
    const awaitingReconciliation = allFiles.filter(file => !isExcludedPath(file.path, rules) && plugin.syncData.excludedPaths?.[file.path]).length;
    await plugin.saveSyncData();
    if (awaitingReconciliation) new Notice(`${awaitingReconciliation} re-included file(s) were skipped; run normal sync to reconcile them first.`);
    // Explicit "overwrite remote" is the one action allowed to clear all
    // existing deletion tombstones for paths that the user wants to restore.
    await rules.assertCurrent();
    await plugin.githubClient.updateRemoteDeletions([], files.map(file => file.path));
    for (const file of files) {
       if (isInternalSyncPath(file.path, plugin) || isFileTooLarge(file.stat.size, plugin)) continue;
       
       const isMarkdown = file.extension === "md";

       let content: string | ArrayBuffer;
       let currentHash: string;

       if (isMarkdown) {
         content = await plugin.app.vault.read(file);
         currentHash = hashContent(content);
       } else {
         content = await plugin.app.vault.readBinary(file);
         currentHash = file.stat.size + "_" + file.stat.mtime;
       }

       const sha = plugin.syncData.files[file.path]?.sha;
       await rules.assertCurrent();
       const newSha = await plugin.githubClient.putFile(file.path, content, sha);
       plugin.syncData.files[file.path] = {
         sha: newSha,
         lastSync: Date.now(),
         hash: currentHash
       };
    }
    await plugin.saveSyncData();
    await plugin.updateStats().catch(e => console.error("Stats update failed:", e));
    new Notice("All assets synced to GitHub");
  } catch (error) {
    console.error("Force sync failed:", error);
    // B3: 失败时弹出通知，用户可感知
    new Notice(`Sync failed: ${(error as Error).message}`);
  } finally {
    plugin.isSyncInProgress = false;
    plugin.enableWatch();
  }
}

export const StartupFullNotesForceOverSync = (plugin: FastSync): void => {
  void overrideRemoteAllFilesImpl(plugin);
};

export async function syncAllFilesImpl(plugin: FastSync, quiet = false): Promise<void> {
  if (plugin.isSyncInProgress) return;
  if (!plugin.githubClient) return;

  plugin.isSyncInProgress = true;
  // Keep observing local events during normal sync; ignore remote writes by path.
  try {
    const rules = await prepareExclusions(plugin);
    const remoteTree = await plugin.githubClient.getTree();
    const remoteDeletions = await plugin.githubClient.getRemoteDeletions();
    if (remoteTree.truncated) {
      throw new Error("GitHub returned a truncated tree; refusing to infer deletions.");
    }
    const allRemoteFilesMap = new Map<string, string>(
      remoteTree.tree.filter(node => node.type === "blob" && !isInternalSyncPath(node.path, plugin)).map(node => [node.path, node.sha] as [string, string])
    );
    // 同步 GitHub 仓库中的所有文件；Markdown 以文字处理，其余文件以 binary 处理。
    // 默认跳过 >10MB；开启“大文件同步”后允许到 GitHub Contents API 的 100MB 上限。
    const maxFileSize = getMaxFileSize(plugin);
    const remoteFiles = remoteTree.tree.filter((node: GitHubTreeNode) => {
      return node.type === "blob" && !isInternalSyncPath(node.path, plugin) &&
        (node.size === undefined || node.size <= maxFileSize);
    });
    const remoteFilesMap = new Map<string, string>(remoteFiles.map((f: GitHubTreeNode) => [f.path, f.sha] as [string, string]));

    const allLocalFiles = plugin.app.vault.getFiles();
    const localFilesMap = new Map<string, TFile>(allLocalFiles.map(f => [f.path, f]));
    const protectedFromUpload = new Set<string>();
    const deferred = await reconcileExclusions(plugin, rules, allRemoteFilesMap, localFilesMap, remoteDeletions);
    await rules.assertCurrent();
    const skipPath = (path: string) => isExcludedPath(path, rules) || deferred.has(path);

    // The shared journal is authoritative even on a new device that has no
    // local file history. This prevents stale local files being re-uploaded.
    for (const path of Object.keys(remoteDeletions)) {
      if (skipPath(path)) continue;
      if (plugin.localCreations.has(path) && localFilesMap.has(path)) {
        // A real local create event is an explicit intention to restore.
        await rules.assertCurrent();
        await plugin.githubClient.updateRemoteDeletions([], [path]);
        delete remoteDeletions[path];
        continue;
      }
      const localFile = localFilesMap.get(path);
      if (localFile) {
        plugin.remoteDeletionPaths.add(path);
        try {
          await rules.assertCurrent();
          await plugin.app.vault.trash(localFile, false);
          localFilesMap.delete(path);
          delete plugin.syncData.files[path];
          protectedFromUpload.add(path);
          dump("Moved tombstoned file to Obsidian trash: " + path);
        } catch (error) {
          if (error instanceof ExclusionChangedError) throw error;
          protectedFromUpload.add(path);
          console.error("Cannot trash remotely deleted file " + path, error);
        } finally {
          plugin.remoteDeletionPaths.delete(path);
        }
      }
      // A stale client may have re-uploaded a deleted file; remove it again.
      if (allRemoteFilesMap.has(path)) {
        plugin.syncData.pendingDeletes[path] ??= Date.now();
      }
    }

    // Reconcile deletions BEFORE the pull phase. Never treat an untracked
    // remote-only file as locally deleted on a device's first sync.
    for (const path of Object.keys(plugin.syncData.files)) {
      if (isInternalSyncPath(path, plugin) || skipPath(path)) continue;
      const localFile = localFilesMap.get(path);
      const remoteSha = allRemoteFilesMap.get(path);

      if (!localFile && remoteSha) {
        // File disappeared locally while the app was closed or watching was off.
        plugin.syncData.pendingDeletes[path] ??= Date.now();
      } else if (localFile && !remoteSha && !plugin.localCreations.has(path)) {
        // Another device deleted this previously-synced file from GitHub.
        // Obsidian trash (rather than permanent deletion) permits recovery.
        plugin.remoteDeletionPaths.add(path);
        try {
          await rules.assertCurrent();
          await plugin.app.vault.trash(localFile, false);
          localFilesMap.delete(path);
          delete plugin.syncData.files[path];
          delete plugin.syncData.pendingDeletes[path];
          dump("Moved remotely deleted file to Obsidian trash: " + path);
        } catch (error) {
          if (error instanceof ExclusionChangedError) throw error;
          console.error("Could not trash remotely deleted file " + path, error);
          protectedFromUpload.add(path);
        } finally {
          plugin.remoteDeletionPaths.delete(path);
        }
      } else if (!localFile && !remoteSha) {
        delete plugin.syncData.files[path];
        delete plugin.syncData.pendingDeletes[path];
      }
    }

    await plugin.saveSyncData();
    await flushPendingDeletes(plugin, remoteFilesMap, rules, deferred);

    // 1. 下拉远端变更
    let step1Count = 0;
    let conflicts = 0;
    for (const [path, remoteSha] of Array.from(remoteFilesMap.entries())) {
      if (skipPath(path) || plugin.syncData.pendingDeletes[path] ||
          Object.prototype.hasOwnProperty.call(remoteDeletions, path)) continue;
      try {
        const localFile = localFilesMap.get(path);
        const localState = plugin.syncData.files[path];

        if (localFile && plugin.localCreations.has(path)) continue;
        const isLocalFileEmpty = localFile && localFile.stat.size === 0 && !localState;
        if (localFile && localState?.hash && localState.sha !== remoteSha) {
          const currentHash = localFile.extension === "md"
            ? hashContent(await plugin.app.vault.read(localFile))
            : localFile.stat.size + "_" + localFile.stat.mtime;
          if (currentHash !== localState.hash) {
            protectedFromUpload.add(path);
            conflicts++;
            continue;
          }
        }
        
        if (!localFile || (localState && localState.sha !== remoteSha) || isLocalFileEmpty) {
          const initialMtime = localFile?.stat.mtime;
          const remoteData = await plugin.githubClient.getFile(path);
          if (plugin.syncData.pendingDeletes[path] || plugin.localCreations.has(path) ||
              (localFile && (plugin.app.vault.getAbstractFileByPath(path) !== localFile || localFile.stat.mtime !== initialMtime)) ||
              (!localFile && plugin.app.vault.getAbstractFileByPath(path))) {
            protectedFromUpload.add(path);
            continue;
          }
          if (remoteData) {
            if (isFileTooLarge(remoteData.size, plugin)) continue;

            await rules.assertCurrent();

            const ext = path.split(".").pop()?.toLowerCase();
            const isMarkdown = ext === "md";
            
            plugin.addIgnoredFile(path);
            
            const folderPath = path.split("/").slice(0, -1).join("/");
            if (folderPath && !plugin.app.vault.getAbstractFileByPath(folderPath)) {
              await plugin.app.vault.createFolder(folderPath);
            }

            let finalContent: string | ArrayBuffer;
            if (!remoteData.content && remoteData.download_url) {
              const downloadRes = await requestUrl({ 
                url: remoteData.download_url,
                headers: plugin.githubClient.headers
              });
              finalContent = downloadRes.arrayBuffer;
            } else {
              finalContent = remoteData.content;
            }

            if (isMarkdown) {
              const content = typeof finalContent === "string" 
                ? GitHubClient.decodeContent(finalContent)
                : new TextDecoder().decode(finalContent);
                
              await rules.assertCurrent();
              if (localFile) await plugin.app.vault.modify(localFile, content);
              else await plugin.app.vault.create(path, content);
              
              plugin.syncData.files[path] = {
                sha: remoteSha,
                lastSync: Date.now(),
                hash: hashContent(content)
              };
            } else {
              let buffer: ArrayBuffer;
              if (typeof finalContent === "string") {
                const binaryString = atob(finalContent.replace(/\n/g, ""));
                const len = binaryString.length;
                const bytes = new Uint8Array(len);
                for (let i = 0; i < len; i++) bytes[i] = binaryString.charCodeAt(i);
                buffer = bytes.buffer;
              } else {
                buffer = finalContent;
              }
              
              await rules.assertCurrent();
              if (localFile) await plugin.app.vault.modifyBinary(localFile, buffer);
              else await plugin.app.vault.createBinary(path, buffer);
              
              const newlyCreatedFile = plugin.app.vault.getAbstractFileByPath(path);
              if (newlyCreatedFile instanceof TFile) {
                 plugin.syncData.files[path] = {
                   sha: remoteSha,
                   lastSync: Date.now(),
                   hash: newlyCreatedFile.stat.size + "_" + newlyCreatedFile.stat.mtime
                 };
              }
            }
            plugin.removeIgnoredFile(path);
            step1Count++;
          }
        }
      } catch (fileError) {
        if (fileError instanceof ExclusionChangedError) throw fileError;
        // 单个文件失败不中断整个同步
        protectedFromUpload.add(path);
        console.error(`Step1 failed for ${path}:`, fileError);
      } finally {
        plugin.removeIgnoredFile(path);
      }
    }


    // 2. 推送本地文件：新增文件 + 本地内容有变化的已有文件
    let step2Push = 0, step2Skip = 0, step2Fail = 0;
    for (const file of allLocalFiles) {
      // The snapshot may include a file removed by remote deletion reconciliation.
      if (plugin.app.vault.getAbstractFileByPath(file.path) !== file ||
          isInternalSyncPath(file.path, plugin) || skipPath(file.path)) continue;
      if (plugin.syncData.pendingDeletes[file.path] || protectedFromUpload.has(file.path) ||
          Object.prototype.hasOwnProperty.call(remoteDeletions, file.path)) continue;
      const isMarkdown = file.extension === "md";
      if (isFileTooLarge(file.stat.size, plugin)) continue;

      try {
        const remoteSha = remoteFilesMap.get(file.path);
        const localState = plugin.syncData.files[file.path];

        // 计算当前内容 hash
        let content: string | ArrayBuffer;
        let currentHash: string;
        if (isMarkdown) {
          content = await plugin.app.vault.read(file);
          currentHash = hashContent(content);
        } else {
          content = await plugin.app.vault.readBinary(file);
          currentHash = file.stat.size + "_" + file.stat.mtime;
        }

        if (plugin.syncData.pendingDeletes[file.path] || plugin.app.vault.getAbstractFileByPath(file.path) !== file) continue;
        if (!remoteSha) {
          // 远端没有 → 新增文件，直接上传
          await rules.assertCurrent();
          const newSha = await plugin.githubClient.putFile(file.path, content);
          plugin.syncData.files[file.path] = {
            sha: newSha,
            lastSync: Date.now(),
            hash: currentHash
          };
          step2Push++;
        } else if (!localState || localState.hash !== currentHash || plugin.localCreations.has(file.path)) {
          // B2: 远端有、但本地内容发生了变化 → 推送本地改动
          await rules.assertCurrent();
          const newSha = await plugin.githubClient.putFile(file.path, content, remoteSha);
          plugin.syncData.files[file.path] = {
            sha: newSha,
            lastSync: Date.now(),
            hash: currentHash
          };
          step2Push++;
        } else {
          // 两端内容一致，只更新本地 sha 缓存（防止 performSync 重复触发）
          plugin.syncData.files[file.path] = {
            sha: remoteSha,
            lastSync: plugin.syncData.files[file.path]?.lastSync ?? Date.now(),
            hash: currentHash  // 更新为当前真实 hash
          };
          step2Skip++;
        }
        if (!plugin.syncData.pendingDeletes[file.path] && plugin.app.vault.getAbstractFileByPath(file.path) === file) plugin.localCreations.delete(file.path);
      } catch (fileError) {
        if (fileError instanceof ExclusionChangedError) throw fileError;
        // 单个文件失败不中断整个同步
        console.error(`Step2 failed for ${file.path}:`, fileError);
        step2Fail++;
      }
    }
    
    // Catch user deletes that arrived while the pull/push steps were running.
    await flushPendingDeletes(plugin, remoteFilesMap, rules, deferred);
    await plugin.saveSyncData();
    await plugin.updateStats().catch(e => console.error("Stats update failed:", e));
    if (conflicts) new Notice(`Sync: ${conflicts} conflicting local/remote edits preserved. Resolve manually.`);
    if (!quiet || step1Count || step2Push || step2Fail) new Notice(`Sync completed${step2Fail ? ` (${step2Fail} uploads failed)` : ""}`);
  } catch (error) {
    console.error("Sync failed:", error);
    // B3: 同步失败时弹出通知
    new Notice(`❌ Sync failed: ${(error as Error).message}`);
  } finally {
    plugin.isSyncInProgress = false;
    plugin.enableWatch();
  }
}

export const StartupFullNotesSync = (plugin: FastSync): void => {
  void syncAllFilesImpl(plugin);
};
