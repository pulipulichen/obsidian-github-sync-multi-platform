import { Plugin, setIcon } from "obsidian";

import { NoteModify, NoteDelete, NoteRename, StartupFullNotesForceOverSync, StartupFullNotesSync, syncAllFilesImpl } from "./lib/fs";
import { SettingTab, PluginSettings, DEFAULT_SETTINGS } from "./setting";
import { GitHubClient } from "./lib/github-api";
import { $, moment } from "./lang/lang";
import { AutoSyncScheduler } from "./lib/auto-sync";
import { calculateWordCount, hashContent } from "./lib/helps";


interface SyncSkipFiles {
  [key: string]: string
}
interface EditorChangeTimeout {
  [key: string]: unknown
}

export interface FileState {
  sha: string;
  lastSync: number;
  hash?: string; // Cache the content hash
}

export interface SyncData {
  files: { [path: string]: FileState };
  pendingDeletes: { [path: string]: number };
  repository?: string;
  excludedPaths?: { [path: string]: boolean };
  ignoreFileState?: { path: string; content: string };
}

export default class FastSync extends Plugin {
  settingTab: SettingTab
  settings: PluginSettings
  githubClient: GitHubClient
  syncData: SyncData = { files: {}, pendingDeletes: {} }
  deletingPaths: Set<string> = new Set()
  remoteDeletionPaths: Set<string> = new Set()
  // Only a real local "create" event may intentionally resurrect a deleted path.
  localCreations: Set<string> = new Set()
  deletionFlushPromise: Promise<void> | null = null
  missingIgnoreNotice = false
  private autoSync = new AutoSyncScheduler(() => syncAllFilesImpl(this, true));
  private layoutReady = false;
  private startupTimer: number | null = null;
  private persistQueue: Promise<void> = Promise.resolve()
  
  isSyncInProgress: boolean = false
  
  syncSkipFiles: SyncSkipFiles = {}
  syncSkipDelFiles: SyncSkipFiles = {}
  syncSkipModifyFiles: SyncSkipFiles = {}
  clipboardReadTip: string = ""

  editorChangeTimeout: EditorChangeTimeout = {}

  ribbonIcon: HTMLElement
  ribbonIconStatus: boolean = false

  isWatchEnabled: boolean = true
  ignoredFiles: Set<string> = new Set()

  enableWatch() {
    this.isWatchEnabled = true
  }

  disableWatch() {
    this.isWatchEnabled = false
  }

  addIgnoredFile(path: string) {
    this.ignoredFiles.add(path)
  }

  removeIgnoredFile(path: string) {
    this.ignoredFiles.delete(path)
  }


  async onload() {
    this.syncSkipFiles = {}

    await this.loadSettings()
    await this.loadSyncData()
    
    this.settingTab = new SettingTab(this.app, this)
    this.addSettingTab(this.settingTab)
    
    this.initGitHubClient()

    // Create Ribbon Icon once
    this.ribbonIcon = this.addRibbonIcon("loader-circle", "Obsidian-Github-Sync-Multi-Platform: " + $("同步全部笔记"), () => {
      StartupFullNotesSync(this)
    })

    this.updateRibbonIcon(!!(this.settings.githubToken && this.settings.githubOwner && this.settings.githubRepo))

    // 注册文件事件（只监听 md 和图片，过滤其他类型在 performSync 内完成）
    // 启动时先禁用 watch，防止 vault 索引触发大量文件事件并发打 API 被 GitHub 限速（422）
    this.disableWatch()
    this.registerEvent(this.app.vault.on("create", (file) => NoteModify(file, this, true, true)))
    this.registerEvent(this.app.vault.on("modify", (file) => NoteModify(file, this, true)))
    this.registerEvent(this.app.vault.on("delete", (file) => NoteDelete(file, this, true)))
    this.registerEvent(this.app.vault.on("rename", (file, oldfile) => NoteRename(file, oldfile, this, true)))

    // 注册命令
    this.addCommand({
      id: "init-all-files",
      name: $("同步全部笔记(覆盖远端)"),
      callback: () => StartupFullNotesForceOverSync(this),
    })

    this.addCommand({
      id: "sync-all-files",
      name: $("同步全部笔记"),
      callback: () => StartupFullNotesSync(this),
    })

    this.app.workspace.onLayoutReady(() => {
      this.layoutReady = true;
      this.enableWatch();
      if (this.settings.syncEnabled && this.settings.syncIntervalSeconds > 0 &&
          this.settings.syncOnStartup && this.isConfigured()) {
        this.startupTimer = window.setTimeout(() => {
          this.startupTimer = null;
          if (this.settings.syncEnabled && this.settings.syncIntervalSeconds > 0 &&
              this.settings.syncOnStartup && this.isConfigured()) StartupFullNotesSync(this);
        }, 1500);
      }
      this.configureAutoSync();
    });
  }

  private isConfigured() {
    return !!(this.settings.githubToken && this.settings.githubOwner && this.settings.githubRepo);
  }

  private configureAutoSync() {
    this.autoSync.configure(this.layoutReady && this.settings.syncEnabled && this.isConfigured()
      ? this.settings.syncIntervalSeconds : 0);
  }

  initGitHubClient() {
    if (this.settings.githubToken && this.settings.githubOwner && this.settings.githubRepo) {
      const repository = `${this.settings.githubOwner}/${this.settings.githubRepo}@${this.settings.githubBranch || "main"}`;
      // A new repository must never inherit the previous repository's deletion history.
      if (this.syncData.repository && this.syncData.repository !== repository) {
        this.syncData = { files: {}, pendingDeletes: {}, repository };
        this.localCreations.clear();
      } else {
        this.syncData.repository = repository;
      }
      this.githubClient = new GitHubClient({
        token: this.settings.githubToken,
        owner: this.settings.githubOwner,
        repo: this.settings.githubRepo,
        branch: this.settings.githubBranch || "main",
      });
    }
  }

  onunload() {
    this.layoutReady = false;
    this.autoSync.stop();
    if (this.startupTimer !== null) window.clearTimeout(this.startupTimer);
    this.startupTimer = null;
  }

  updateRibbonIcon(status: boolean) {
    if (status) {
      setIcon(this.ribbonIcon, "rotate-cw")
      this.ribbonIcon.setAttribute("aria-label", "Obsidian-Github-Sync-Multi-Platform: " + $("同步全部笔记") + " (Configured)")
    } else {
      setIcon(this.ribbonIcon, "loader-circle")
      this.ribbonIcon.setAttribute("aria-label", "Obsidian-Github-Sync-Multi-Platform: " + $("同步全部笔记") + " (Not Configured)")
    }
  }

  /**
   * 统一持久化入口：settings 和 syncData 始终存储在同一个对象中，
   * 避免 saveSettings / saveSyncData 互相覆盖对方的数据。
   */
  async persistData() {
    // Serialize writes: concurrent vault events must not overwrite newer tombstones.
    const snapshot = JSON.parse(JSON.stringify({
      settings: this.settings,
      syncData: this.syncData,
      localCreations: [...this.localCreations],
    }));
    this.persistQueue = this.persistQueue.catch(error => {
      console.error("Previous sync state write failed:", error);
    }).then(() => this.saveData(snapshot));
    await this.persistQueue;
  }

  async loadSettings() {
    const data = await this.loadData() ?? {};
    // 兼容旧版本：旧版直接把 settings 字段铺在顶层
    const savedSettings = data.settings ?? data;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, savedSettings);
    if (![0, 30, 60, 180, 300, 600, 900, 1800].includes(this.settings.syncIntervalSeconds)) this.settings.syncIntervalSeconds = 300;
  }

  async saveSettings() {
    this.initGitHubClient()
    this.updateRibbonIcon(!!(this.settings.githubToken && this.settings.githubOwner && this.settings.githubRepo))
    this.configureAutoSync();
    await this.persistData()
  }

  async loadSyncData() {
    const data = await this.loadData() ?? {};
    this.syncData = {
      files: data.syncData?.files ?? {},
      pendingDeletes: data.syncData?.pendingDeletes ?? {},
      repository: data.syncData?.repository,
      excludedPaths: data.syncData?.excludedPaths ?? {},
      ignoreFileState: data.syncData?.ignoreFileState,
    };
    this.localCreations = new Set(Array.isArray(data.localCreations) ? data.localCreations.filter((path: unknown): path is string => typeof path === "string") : []);
  }

  async saveSyncData() {
    await this.persistData();
  }

  async updateStats() {
    if (!this.githubClient) return;

    const stats: { [month: string]: number } = {};
    const files = this.app.vault.getMarkdownFiles();

    for (const file of files) {
      const content = await this.app.vault.read(file);
      const wordCount = calculateWordCount(content);
      const month = moment(file.stat.mtime).format("YYYY-MM");
      stats[month] = (stats[month] || 0) + wordCount;
    }

    const path = `${this.app.vault.configDir}/sync-stats.json`;
    const hash = hashContent(JSON.stringify(Object.entries(stats).sort(([a], [b]) => a.localeCompare(b))));
    if (this.syncData.files[path]?.hash === hash) return;
    const statsJson = JSON.stringify({
      lastUpdate: Date.now(),
      monthlyStats: stats
    }, null, 2);

    try {
      const existingSha = this.syncData.files[path]?.sha;
      const newSha = await this.githubClient.putFile(path, statsJson, existingSha);
      this.syncData.files[path] = {
        sha: newSha,
        lastSync: Date.now(),
        hash
      };
      await this.saveSyncData();
    } catch (e) {
      console.error("Failed to update stats on GitHub", e);
    }
  }
}
