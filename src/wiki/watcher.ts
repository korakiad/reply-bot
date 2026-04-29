import chokidar from "chokidar";
import { loadVault } from "./loader.ts";
import { createWikiIndex, type WikiIndex } from "./index.ts";
import { log } from "../lib/log.ts";

export interface VaultManager {
  current(): WikiIndex;
  stop(): Promise<void>;
}

export async function startVaultWatcher(rootDir: string): Promise<VaultManager> {
  let notes = await loadVault(rootDir);
  let index = await createWikiIndex(notes);
  log.info({ vaultPath: rootDir, count: notes.length }, "vault loaded");

  let rebuildTimer: NodeJS.Timeout | null = null;
  const scheduleRebuild = () => {
    if (rebuildTimer) clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(async () => {
      try {
        notes = await loadVault(rootDir);
        index = await createWikiIndex(notes);
        log.info({ count: notes.length }, "vault index rebuilt");
      } catch (err) {
        log.error({ err }, "vault rebuild failed");
      }
    }, 250);
  };

  const watcher = chokidar.watch(rootDir, {
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 200 },
  });
  watcher.on("add", scheduleRebuild);
  watcher.on("change", scheduleRebuild);
  watcher.on("unlink", scheduleRebuild);

  return {
    current: () => index,
    stop: async () => {
      if (rebuildTimer) clearTimeout(rebuildTimer);
      await watcher.close();
    },
  };
}
