/** Single timer per Vault; schedule next run only after the previous finishes. */
export class AutoSyncScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seconds = 0;
  private running = false;
  constructor(private readonly sync: () => Promise<void>) {}
  configure(seconds: number) {
    if (seconds === this.seconds) return;
    this.stop();
    this.seconds = seconds;
    this.schedule();
  }
  stop() {
    this.seconds = 0;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
  private schedule() {
    if (this.seconds <= 0 || this.running || this.timer !== null) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      if (this.seconds <= 0) return;
      this.running = true;
      try { await this.sync(); }
      catch (error) { console.error("Scheduled sync failed:", error); }
      finally { this.running = false; this.schedule(); }
    }, this.seconds * 1000);
  }
}
