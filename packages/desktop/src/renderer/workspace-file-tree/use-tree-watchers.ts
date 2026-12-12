// Adapted from ZCode workspace-file-tree; see licenses/third-party-notices.txt.
import { useEffect, useRef } from "react";
import type { IFileWatcherService } from "./services.ts";

interface WorkspaceFileTreeWatcherRegistration {
  subscription: { dispose: () => void };
  unwatch: () => Promise<void>;
}

function releaseWatcherRegistration(
  directoryPath: string,
  registration: WorkspaceFileTreeWatcherRegistration,
) {
  registration.subscription.dispose();
  unwatchDirectory(directoryPath, registration.unwatch());
}

function unwatchDirectory(directoryPath: string, unwatch: Promise<void>) {
  void unwatch.catch((error) => {
    console.warn("[WorkspaceFileTree] 停止监听目录失败", {
      path: directoryPath,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

export function useWorkspaceFileTreeWatchers({
  fileWatcherService,
  watchedDirectoryPaths,
  onDirectoryChange,
}: {
  fileWatcherService: IFileWatcherService;
  watchedDirectoryPaths: Set<string>;
  onDirectoryChange: (path: string) => void;
}) {
  const fileWatcherServiceRef = useRef(fileWatcherService);
  const watcherGenerationRef = useRef(0);
  const watchedDirectoryPathsRef = useRef<Set<string>>(new Set());
  const watcherRegistrationsRef = useRef<Map<string, WorkspaceFileTreeWatcherRegistration>>(new Map());
  const pendingWatcherDirectoryPathsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (fileWatcherServiceRef.current !== fileWatcherService || watchedDirectoryPaths.size === 0) {
      watcherGenerationRef.current += 1;
      for (const [directoryPath, registration] of watcherRegistrationsRef.current) {
        releaseWatcherRegistration(directoryPath, registration);
      }
      watcherRegistrationsRef.current = new Map();
      pendingWatcherDirectoryPathsRef.current = new Set();
      fileWatcherServiceRef.current = fileWatcherService;
    }

    watchedDirectoryPathsRef.current = watchedDirectoryPaths;

    for (const [directoryPath, registration] of watcherRegistrationsRef.current) {
      if (!watchedDirectoryPaths.has(directoryPath)) {
        watcherRegistrationsRef.current.delete(directoryPath);
        releaseWatcherRegistration(directoryPath, registration);
      }
    }

    // A late acknowledgement must only remove its own generation's pending entry.
    const pending = pendingWatcherDirectoryPathsRef.current;
    for (const directoryPath of watchedDirectoryPaths) {
      if (watcherRegistrationsRef.current.has(directoryPath) || pending.has(directoryPath)) {
        continue;
      }

      pending.add(directoryPath);
      const watcherGeneration = watcherGenerationRef.current;
      void fileWatcherService
        .watch({ path: directoryPath })
        .then(({ id }) => {
          pending.delete(directoryPath);
          if (
            watcherGeneration !== watcherGenerationRef.current ||
            !watchedDirectoryPathsRef.current.has(directoryPath)
          ) {
            unwatchDirectory(directoryPath, fileWatcherService.unwatch({ id }));
            return;
          }

          const subscription = fileWatcherService.onDynamicChange(id)((event) => {
            if (watcherGeneration === watcherGenerationRef.current) onDirectoryChange(event.dirPath);
          });
          watcherRegistrationsRef.current.set(directoryPath, {
            subscription,
            unwatch: () => fileWatcherService.unwatch({ id }),
          });
        })
        .catch((error) => {
          pending.delete(directoryPath);
          console.warn("[WorkspaceFileTree] 监听目录失败", {
            path: directoryPath,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }

    return undefined;
  }, [fileWatcherService, onDirectoryChange, watchedDirectoryPaths]);

  useEffect(
    () => () => {
      watcherGenerationRef.current += 1;
      pendingWatcherDirectoryPathsRef.current = new Set();
      for (const [directoryPath, registration] of watcherRegistrationsRef.current) {
        releaseWatcherRegistration(directoryPath, registration);
      }
      watcherRegistrationsRef.current = new Map();
      watchedDirectoryPathsRef.current = new Set();
    },
    [],
  );
}
