import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Clip, ProjectWithClips } from "@/types/project";
import { projectCache } from "@/utils/projectCache";

// The parts of a clip that make up the user's editing. Thumbnails, waveforms and proxies arriving
// in the background are deliberately left out: they are not edits.
// A load whose signature changed while it was pending may predate an edit, so it is read again.
export function editSignature(clips: Clip[] | undefined): string {
  return (clips ?? [])
    .map((c) => [c.id, c.include, c.sort_order, c.in_ms, c.out_ms, c.clip_volume, c.zoom_mode, c.focal_x, c.focal_y].join(":"))
    .join("|");
}

/**
 * #334: one owner of a screen's project data. `setClips` writes the in-memory copy
 * (projectCache) before the screen, so the next screen never starts from an older film, also
 * when a save finishes after this screen was left.
 */
export function useProjectClips(projectId: string | undefined, onLoaded?: (data: ProjectWithClips) => void) {
  const id = projectId ?? "";
  const cached = projectCache.get(id);
  const [clips, setClipsState] = useState<Clip[]>(cached?.clips ?? []);
  const [projectName, setProjectName] = useState(cached?.name ?? "");
  const [hasProject, setHasProject] = useState(!!cached);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  const setClips = useCallback((update: SetStateAction<Clip[]>) => {
    const held = projectCache.get(id);
    // Nothing loaded yet: never create a copy, or a half-built list would pass for the project.
    if (!held) { setClipsState(update); return; }
    const next = typeof update === "function" ? update(held.clips) : update;
    projectCache.set(id, { ...held, clips: next });
    setClipsState(next);
  }, [id]);

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    setLoadFailed(false);
    const load = () => {
      const before = editSignature(projectCache.get(id)?.clips);
      invoke<ProjectWithClips>("get_project", { projectId: id })
        .then((data) => {
          if (cancelled) return;
          // An edit was made while this was loading, so the answer may predate it: read again.
          if (editSignature(projectCache.get(id)?.clips) !== before) { load(); return; }
          projectCache.set(id, { name: data.project.name, clips: data.clips });
          setClipsState(data.clips);
          setProjectName(data.project.name);
          setHasProject(true);
          onLoadedRef.current?.(data);
        })
        .catch((err) => {
          if (cancelled) return;
          invoke("diag_log_cmd", { line: `project-load-failed id=${id} err=${String(err)}` }).catch(() => {});
          setLoadFailed(true);
        });
    };
    load();
    return () => { cancelled = true; };
  }, [id, attempt]);

  const retryLoad = useCallback(() => setAttempt((n) => n + 1), []);

  return { clips, setClips, projectName, hasProject, loadFailed, retryLoad };
}
