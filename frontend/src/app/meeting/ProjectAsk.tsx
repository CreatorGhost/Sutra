// Right after a meeting stops: which project was it for? The answer shapes the notes (the project's
// brief, people and code folders), so they wait for it, but only briefly (PROJECT_DEADLINE_MS, 15 s): then
// Sutra decides and writes them. The question stays up a few minutes longer, and an answer given after
// the notes were written is applied to them (recorder.tsx). The model that writes them can be switched
// here too (say your usual one is out of quota); like every model picker it becomes the default for later
// AI work as well.
import { Sparkles, X } from "lucide-react";
import { useRecorder } from "../recorder";
import { projectColor, projectName } from "../projects/model";
import { useProjects } from "./ProjectChip";
import { EnginePicker } from "../EnginePicker";

export function ProjectAsk() {
  const { state, answerProject } = useRecorder();
  const projects = useProjects(state.askProject ? 1 : 0);
  if (!state.askProject) return null;
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-labelledby="pa-title">
      <div className="sheet project-ask">
        <div className="sheet-head"><h2 id="pa-title">Which project was this meeting for?</h2></div>
        <p className="d">Its notes are written with that project's brief, people and code. After about 15 seconds Sutra decides and starts writing them — an answer you give later is still applied.</p>
        <div className="pa-list">
          {projects.map((p) => (
            <button key={p.id} className="btn" onClick={() => answerProject(p.id)}>
              <span className="pdot" style={{ ["--pc" as any]: projectColor(p) }} /> {projectName(p)}
            </button>
          ))}
        </div>
        <div className="pa-model"><span className="faint">Write the notes with</span><EnginePicker /></div>
        <div className="actions">
          <button className="btn" onClick={() => answerProject(null)}><X size={14} /> No project</button>
          <button className="btn primary" onClick={() => answerProject(undefined)}><Sparkles size={14} /> Let Sutra decide</button>
        </div>
      </div>
    </div>
  );
}
