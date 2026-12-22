import { useEffect, type ComponentType } from "react";
import { Routes, Route, Navigate, useParams } from "react-router-dom";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import Upload from "@/pages/Upload";
import Library from "@/pages/Library";
import Trimmer from "@/pages/Trimmer";
import Arrange from "@/pages/Arrange";
import Sound from "@/pages/Sound";
import Render from "@/pages/Render";
import { AppShell } from "@/components/AppShell";

// #334: a new screen for each project. A reused one carried the previous project's clips,
// selection and refs, and a save finishing late could put them on, or save them against, the other.
function PerProject({ screen: Screen }: { screen: ComponentType }) {
  const { projectId } = useParams();
  return <Screen key={projectId} />;
}

export default function App() {
  useEffect(() => {
    // Close the native Win32 splash (Batch A4) — fires when React has actually mounted.
    invoke("confirm_app_loaded").catch(() => {});
  }, []);

  useEffect(() => {
    const unlisten = listen("wsl-check-failed", () => {
      alert(
        "WSL2 is required.\nOpen PowerShell as Administrator and run: wsl --install"
      );
    });
    return () => {
      unlisten.then((f) => f());
    };
  }, []);

  return (
    <AppShell>
      <Routes>
        <Route path="/" element={<Navigate to="/upload" replace />} />
        <Route path="/upload" element={<Upload />} />
        <Route path="/library" element={<Library />} />
        <Route path="/trimmer/:projectId" element={<PerProject screen={Trimmer} />} />
        <Route path="/arrange/:projectId" element={<PerProject screen={Arrange} />} />
        <Route path="/sound/:projectId" element={<PerProject screen={Sound} />} />
        <Route path="/render/:projectId" element={<PerProject screen={Render} />} />
      </Routes>
    </AppShell>
  );
}
