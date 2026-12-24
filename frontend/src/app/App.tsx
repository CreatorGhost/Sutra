import { lazy, Suspense, useEffect, useRef, useState, type ComponentType } from "react";
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { Capacitor } from "@capacitor/core";
import { App as CapApp } from "@capacitor/app";
import { api } from "../local/sutra";
import { AUTH_EXPIRED_EVENT } from "../providers/cloudProvider";
import { desktop } from "../desktop/bridge";
import { pairingActive } from "../pairing/model";
import { syncNativeChrome } from "../lib/nativeChrome";
import { startPairingRuntime } from "../pairing/runtime";
import { DownloadChip } from "./DownloadChip";
import { ErrorBoundary, reportError } from "./ErrorBoundary";
import { useIntegrations } from "./integrations";
import { DictationWelcome, Home, PhoneSetup, SetupPage } from "./Home";
import { dictation, dictationAvailable, onDictationMaybeChanged, whyOffText } from "../lib/dictation";
import { LiveView } from "./LiveView";
import { RecorderProvider, useRecorder } from "./recorder";
import { RECOVERED_NOTICE, recoverPendingAudio } from "../capture/pendingAudio";
import { notifyDataChanged } from "./events";
import { ProjectAsk } from "./meeting/ProjectAsk";
import type { SectionId } from "./SettingsSheet";
import { OPEN_PALETTE_EVENT, Sidebar } from "./Sidebar";
import { useToast } from "./ui";
import { AppBanner } from "./AppBanner";
import { dismissAppNotice, pushAppNotice } from "./notices";
import { matchesShortcut, RECORD_SHORTCUT } from "./platform";
import { useMedia } from "./settings/kit";

// Pages load when first opened, so the first paint only needs Home, the sidebar and the recorder. The
// force-graph canvas is the heaviest; Settings brings the engine and speech-model screens.
const named = <K extends string>(load: () => Promise<Record<K, ComponentType<any>>>, name: K) =>
  lazy(() => load().then((m) => ({ default: m[name] })));
const GraphPage = named(() => import("./graph/GraphPage"), "GraphPage");
const MeetingView = named(() => import("./MeetingView"), "MeetingView");
const AskAll = named(() => import("./AskAll"), "AskAll");
const ProjectsPage = named(() => import("./projects/ProjectsPage"), "ProjectsPage");
const ProjectPage = named(() => import("./projects/ProjectPage"), "ProjectPage");
const SettingsSheet = named(() => import("./SettingsSheet"), "SettingsSheet");
const PeoplePage = named(() => import("./people/PeoplePages"), "PeoplePage");
const PersonPage = named(() => import("./people/PeoplePages"), "PersonPage");
const CommandPalette = named(() => import("./palette/CommandPalette"), "CommandPalette");

export default function App() {
  return (
    <RecorderProvider>
      <ErrorBoundary scope="app">
        <Shell />
      </ErrorBoundary>
    </RecorderProvider>
  );
}

function Shell() {
  const { pathname } = useLocation();
  const nav = useNavigate();
  const { state: rec, start, stop } = useRecorder();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SectionId | undefined>(undefined);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Anything can open a specific Settings section (e.g. the Ask bar's "Manage engines…").
  useEffect(() => {
    const on = (e: Event) => { setSettingsSection((e as CustomEvent<SectionId | undefined>).detail); setSettingsOpen(true); };
    window.addEventListener("sutra:open-settings", on);
    const palette = () => setPaletteOpen(true);
    window.addEventListener(OPEN_PALETTE_EVENT, palette);
    return () => { window.removeEventListener("sutra:open-settings", on); window.removeEventListener(OPEN_PALETTE_EVENT, palette); };
  }, []);
  const [toast, showToast] = useToast();
  const detail = pathname !== "/";
  // Phone, first run: connect to the Mac before anything else (skippable). Desktop never sees this.
  const phone = !desktop && Capacitor.isNativePlatform();
  const [pairingSetup, setPairingSetup] = useState<boolean | null>(phone ? null : true);
  // Android, then: the mic bubble that types into any app. Shown once, also after updating to it.
  const [dictationSetup, setDictationSetup] = useState(true);
  useEffect(() => {
    if (phone) void api.getSettings().then((s) => {
      setDictationSetup(!dictationAvailable() || !!(s as Record<string, unknown>)["setup_dictation"]);
      setPairingSetup(!!(s as Record<string, unknown>)["setup_pairing"]);
    }).catch(() => setPairingSetup(true));
  }, [phone]);

  // Android: the bubble was on and now isn't. Say why, with the way back.
  useEffect(() => {
    if (!dictationAvailable()) return;
    const look = () => void dictation.status().then((d) => {
      const why = d.running ? null : whyOffText(d.whyOff);
      if (!why) { dismissAppNotice("dictation-off"); return; }
      pushAppNotice({ id: "dictation-off", kind: "notice", text: why, action: { label: "Turn on", run: () => { setSettingsSection("dictation"); setSettingsOpen(true); } } });
    }).catch(() => {});
    look();
    return onDictationMaybeChanged(look);
  }, []);

  // Android: the mic bubble was tapped before voice typing was set up.
  useEffect(() => {
    if (!dictationAvailable()) return;
    const h = dictation.addListener("open", (e) => { setSettingsSection(e.section as SectionId); setSettingsOpen(true); });
    return () => { void h.then((x) => x.remove()); };
  }, []);

  // Errors nothing caught (a failed promise, an exception in a handler) go to the log, not into the void.
  useEffect(() => {
    const onError = (e: ErrorEvent) => reportError("error", e.error ?? e.message);
    const onRejection = (e: PromiseRejectionEvent) => reportError("unhandled-rejection", e.reason);
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => { window.removeEventListener("error", onError); window.removeEventListener("unhandledrejection", onRejection); };
  }, []);

  // Desktop: the main process can deep-link us (pill "Open", tray).
  useEffect(() => desktop?.onNavigate((p) => nav(p)), [nav]);

  // Phone paired with a Mac: connect to it and send any recordings still waiting on the phone.
  useEffect(() => { startPairingRuntime(); }, []);

  // Self-heal once per launch: finish any recording that was transcribed but never turned into notes
  // (app quit mid-processing, offline, crash). Delayed so it never competes with first paint. A phone
  // paired with a Mac leaves this to its queue, which owns those recordings (two passes would race).
  const navRef = useRef(nav);
  navRef.current = nav;
  // Desktop: first, transcribe audio a crash/kill left in the pending-audio spool and write those notes.
  useEffect(() => {
    const t = setTimeout(() => {
      void api.getSettings().then(async (s) => {
        if (!desktop && pairingActive(s)) return;
        if (desktop?.spool) {
          const r = await recoverPendingAudio().catch((e) => { console.warn("[sutra] pending-audio recovery failed", e); return null; });
          if (r?.recovered.length) {
            // A banner, not a toast: it stays until read, and opens the meeting it saved.
            const cid = r.recovered.length === 1 ? await api.conversationForSession(r.recovered[0]).catch(() => null) : null;
            pushAppNotice({
              id: "recovered", kind: "notice", autoHideMs: 60_000,
              text: r.recovered.length === 1 ? RECOVERED_NOTICE : `${RECOVERED_NOTICE.replace(/^Recovered a recording that was/, `Recovered ${r.recovered.length} recordings that were`)}`,
              action: cid != null ? { label: "Open", run: () => navRef.current(`/m/${cid}`) } : undefined,
            });
          }
          if (r?.sessions.length) notifyDataChanged();
        }
        await api.reprocessIncomplete();
      }).catch((e) => console.warn("[sutra] launch recovery failed", e));
    }, 2500);
    return () => clearTimeout(t);
  }, []);

  // Phone: daily recap notification (native only; no-op elsewhere).
  // MCP bridge (when sharing with AI tools is on) + daily recap (phone notification / desktop reminder).
  useIntegrations();

  useEffect(() => {
    const onExpired = () => showToast("Your Sutra session expired");
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  }, [showToast]);

  // Android back: stop a live recording first, else go back, else minimise.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const h = CapApp.addListener("backButton", () => {
      if (rec.status === "recording") void stop();
      else if (window.location.pathname !== "/") nav(-1);
      else void CapApp.minimizeApp();
    });
    return () => { void h.then((x) => x.remove()); };
  }, [rec.status, stop, nav]);

  useEffect(() => { void syncNativeChrome(detail); }, [detail]);

  // ⌘/Ctrl+, opens settings; ⌘/Ctrl+K focuses search; ⌘⇧R / Ctrl+Shift+R starts or stops recording.
  const recRef = useRef({ rec, start, stop });
  recRef.current = { rec, start, stop };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      if (matchesShortcut(e, RECORD_SHORTCUT)) {
        e.preventDefault();
        if (e.repeat) return;
        const { rec: r, start: go, stop: halt } = recRef.current;
        if (r.capture === "recording") void halt();
        else if (r.capture === "idle") { void go(); navRef.current("/live"); }
        return;
      }
      if (e.shiftKey || e.altKey) return;
      if (e.key === ",") { e.preventDefault(); setSettingsOpen(true); }
      // ⌘K / Ctrl+K: the command palette (press again to close it).
      if (e.key.toLowerCase() === "k") { e.preventDefault(); setPaletteOpen((v) => !v); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // Phone list view: the pane is hidden, so the banner sits in the sidebar instead.
  const narrow = useMedia("(max-width: 820px)");
  const bannerInSidebar = narrow && !detail;

  if (pairingSetup === null) return null;
  if (!pairingSetup) return <PhoneSetup put={async (patch) => { await api.putSettings(patch); setPairingSetup(true); }} />;
  if (!dictationSetup) return <DictationWelcome onDone={() => { setDictationSetup(true); void api.putSettings({ setup_dictation: true }); }} />;

  return (
    <div className={`shell${detail ? " detail" : ""}`}>
      <Sidebar onOpenSettings={() => { setSettingsSection(undefined); setSettingsOpen(true); }} banner={bannerInSidebar ? <AppBanner /> : null} />
      <main className="pane">
        {!bannerInSidebar && <AppBanner />}
        <ErrorBoundary scope="screen" resetKey={pathname}>
        <Suspense fallback={<div className="route-loading" aria-busy="true" />}>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/m/:id" element={<MeetingView />} />
            <Route path="/live" element={<LiveView />} />
            <Route path="/ask" element={<AskAll />} />
            <Route path="/projects" element={<ProjectsPage />} />
            <Route path="/projects/:id" element={<ProjectPage />} />
            <Route path="/graph" element={<GraphPage />} />
            <Route path="/people" element={<PeoplePage />} />
            <Route path="/people/:id" element={<PersonPage />} />
            <Route path="/setup" element={<SetupPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
        </ErrorBoundary>
      </main>
      {settingsOpen && <Suspense fallback={null}><SettingsSheet initialSection={settingsSection} onClose={() => setSettingsOpen(false)} /></Suspense>}
      {paletteOpen && <Suspense fallback={null}><CommandPalette onClose={() => setPaletteOpen(false)}
        openSettings={(s?: string) => { setSettingsSection(s as SectionId | undefined); setSettingsOpen(true); }} /></Suspense>}
      <ProjectAsk />
      <DownloadChip onDone={showToast} />
      {toast}
    </div>
  );
}
