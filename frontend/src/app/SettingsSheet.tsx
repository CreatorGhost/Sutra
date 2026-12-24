import { useEffect, useRef, useState, type ComponentType } from "react";
import { useLocation } from "react-router-dom";
import { ArrowLeft, Archive, Bell, Brain, ChevronRight, Laptop, Mic, Plug, Settings2, SlidersHorizontal, Smartphone, Sparkles, UserRound, Users, X } from "lucide-react";
import { api } from "../local/sutra";
import { desktop } from "../desktop/bridge";
import { useToast } from "./ui";
import { Intelligence } from "./Intelligence";
import { useMedia, type SectionProps } from "./settings/kit";
import { GeneralSection } from "./settings/GeneralSection";
import { PeopleSection } from "./settings/PeopleSection";
import { ContextSection } from "./settings/ContextSection";
import { ConnectionsSection } from "./settings/ConnectionsSection";
import { PhonesSection } from "./settings/PhonesSection";
import { BackupSection } from "./settings/BackupSection";
import { RecapSection } from "./settings/RecapSection";
import { AdvancedSection } from "./settings/AdvancedSection";
import { AccountSection } from "./settings/AccountSection";
import { MacSection } from "./settings/MacSection";
import { DictationSection } from "./settings/DictationSection";
import { dictationAvailable } from "../lib/dictation";
import "./settings/settings.css";

function IntelligenceSection({ settings, put }: SectionProps) {
  return <Intelligence settings={settings} onChange={(p) => put({ ...p, setup_engines: true })} />;
}

export type SectionId = "general" | "mac" | "intelligence" | "people" | "context" | "connections" | "phones" | "backup" | "recap" | "advanced" | "account" | "dictation";
type Group = "You" | "Recording & AI" | "Devices" | "Data";
const SECTIONS: { id: SectionId; label: string; group: Group; desc: string; icon: ComponentType<{ size?: number }>; view: ComponentType<SectionProps> }[] = [
  { id: "general", label: "General", group: "You", desc: "Your name, microphone, meeting detection and appearance.", icon: Settings2, view: GeneralSection },
  { id: "people", label: "People", group: "You", desc: "Who Sutra knows by voice — rename, merge, or forget.", icon: Users, view: PeopleSection },
  { id: "context", label: "Your context", group: "You", desc: "What Sutra has learned about you, to write better notes.", icon: Brain, view: ContextSection },
  { id: "intelligence", label: "Intelligence", group: "Recording & AI", desc: "What writes your notes and what transcribes your meetings.", icon: Sparkles, view: IntelligenceSection },
  // Android only: iOS doesn't let an app type into other apps this way.
  ...(dictationAvailable() ? [{ id: "dictation" as const, label: "Voice typing", group: "Recording & AI" as const, desc: "Speak instead of typing, in any app.", icon: Mic, view: DictationSection }] : []),
  { id: "recap", label: "Daily recap", group: "Recording & AI", desc: "A short summary of your day.", icon: Bell, view: RecapSection },
  // Phone/web: pair with Sutra on a computer (Mac or Windows), which then transcribes and writes the notes.
  ...(desktop ? [] : [{ id: "mac" as const, label: "Your computer", group: "Devices" as const, desc: "The computer this phone sends recordings to.", icon: Laptop, view: MacSection }]),
  // Pairing the phone app with this computer (it transcribes and writes notes for the phone).
  ...(desktop ? [{ id: "phones" as const, label: "Phones", group: "Devices" as const, desc: "Record on your phone; this computer writes the notes.", icon: Smartphone, view: PhonesSection }] : []),
  { id: "connections", label: "Connections", group: "Devices", desc: "Let your AI tools read your meetings.", icon: Plug, view: ConnectionsSection },
  { id: "backup", label: "Backup & restore", group: "Data", desc: "Export everything, or bring it back.", icon: Archive, view: BackupSection },
  { id: "advanced", label: "Advanced", group: "Data", desc: "Audio waiting to be transcribed, and settings for troubleshooting.", icon: SlidersHorizontal, view: AdvancedSection },
  // Accounts, cloud sync and plans are phone/web only; the desktop app works without an account.
  ...(desktop ? [] : [{ id: "account" as const, label: "Account", group: "Data" as const, desc: "Sign in, sync and plan.", icon: UserRound, view: AccountSection }]),
];
const GROUPS: Group[] = ["You", "Recording & AI", "Devices", "Data"];

// Remember the last section while the app runs, so reopening Settings lands where you were.
let lastSection: SectionId = "general";

/** Everything configurable, in one calm sheet: a quiet section list on the left (wide) or a list ⇄
 *  section flow (phone). Pipeline settings live in the on-device DB; desktop-only detection prefs
 *  live in the main process (so detection works before any window has loaded). */
export function SettingsSheet({ onClose, initialSection }: { onClose: () => void; initialSection?: SectionId }) {
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const narrow = useMedia("(max-width: 820px)");
  const [section, setSection] = useState<SectionId>(() => initialSection ?? lastSection);
  // Phone: start on the list unless a section was asked for.
  const [showList, setShowList] = useState(!initialSection);
  const [toast, showToast] = useToast();

  useEffect(() => { void api.getSettings().then(setSettings); }, []);
  // A link inside Settings that goes to a page (People, a meeting) closes the sheet.
  const { pathname } = useLocation();
  const firstPath = useRef(pathname);
  useEffect(() => { if (pathname !== firstPath.current) onClose(); }, [pathname, onClose]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(".settings-sheet .menu")) return; // Esc closes the open row menu first
      if (narrow && !showList) setShowList(true);
      else onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, narrow, showList]);

  const put = async (patch: Record<string, unknown>) => { setSettings(await api.putSettings(patch)); };
  const open = (id: SectionId) => { lastSection = id; setSection(id); setShowList(false); };

  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];
  const View = current.view;
  const listing = narrow && showList;
  const body = settings && <View settings={settings} put={put} toast={showToast} />;

  return (
    <div className="overlay settings-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="sheet settings-sheet" role="dialog" aria-modal="true" aria-label="Settings">
        <div className={`sheet-head${narrow && !listing ? " with-back" : ""}`}>
          {narrow && !listing && <button className="icon-btn ghost sm" onClick={() => setShowList(true)} aria-label="All settings"><ArrowLeft size={18} /></button>}
          <h2>{narrow && !listing ? current.label : "Settings"}</h2>
          <button className="icon-btn ghost sm" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>

        {narrow ? (
          <div className="set-body">
            <div className="set-content" style={{ paddingTop: 0 }}>
              {listing ? (
                GROUPS.map((g) => {
                  const items = SECTIONS.filter((s) => s.group === g);
                  if (!items.length) return null;
                  return (
                    <div key={g} className="set-group">
                      <div className="set-label">{g}</div>
                      <div className="set-card set-nav-card">
                        {items.map((s) => (
                          <button key={s.id} className="set-row" onClick={() => open(s.id)}>
                            <s.icon size={17} />
                            <div className="grow"><div className="t">{s.label}</div><div className="d">{s.desc}</div></div>
                            <ChevronRight size={16} />
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })
              ) : body}
            </div>
          </div>
        ) : (
          <div className="set-body">
            <nav className="set-nav" aria-label="Settings sections">
              {GROUPS.map((g) => {
                const items = SECTIONS.filter((s) => s.group === g);
                if (!items.length) return null;
                return (
                  <div key={g} className="set-nav-group">
                    <div className="set-nav-label">{g}</div>
                    {items.map((s) => (
                      <button key={s.id} aria-current={s.id === section ? "page" : undefined} onClick={() => open(s.id)}>
                        <s.icon size={16} />{s.label}
                      </button>
                    ))}
                  </div>
                );
              })}
            </nav>
            <div className="set-content" key={section}>
              <header className="set-section-head">
                <h3>{current.label}</h3>
                <p>{current.desc}</p>
              </header>
              {body}
            </div>
          </div>
        )}
      </div>
      {toast}
    </div>
  );
}
