// Settings → Voice typing (Android): turn on the mic bubble that types what you say into any app, and the
// words, snippets and history that go with it. DictationSetup is also the first-run checklist's row.
import { useCallback, useEffect, useState } from "react";
import { BatteryFull, Check, Copy, KeyRound, Mic, Plus, Trash2, X } from "lucide-react";
import { dictation, keepRunningSteps, onDictationMaybeChanged, whyOffText, type DictationPatch, type DictationStatus, type Snippet } from "../../lib/dictation";
import { friendlyError } from "../ui";
import { Group, Row, SwitchRow, copy, type SectionProps } from "./kit";
import "./settings.css";

export function useDictation() {
  const [d, setD] = useState<DictationStatus | null>(null);
  const refresh = useCallback(() => { void dictation.status().then(setD).catch(() => {}); }, []);
  useEffect(() => { refresh(); return onDictationMaybeChanged(refresh); }, [refresh]);
  return { d, setD, refresh };
}

/** What's left to do before the bubble works. `one`: the first-run screen, a single step at a time, centred. */
export function DictationSetup({ onChange, one = false, onSkipBattery }: { onChange: () => void; one?: boolean; onSkipBattery?: () => void }) {
  const { d, setD } = useDictation();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!d) return null;

  const run = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try { await fn(); } catch (e) { setErr(String((e as Error)?.message ?? e)); }
  };
  const saveKey = () => run(async () => {
    setBusy(true);
    try { setD(await dictation.setKey({ key })); setKey(""); onChange(); } finally { setBusy(false); }
  });
  const askMic = () => run(async () => { await dictation.requestMic(); setD(await dictation.status()); onChange(); });

  const small = one ? "" : " sm";
  const steps = [
    // The disclosure Google Play asks for: what the access is for, in the app, with a tap to agree.
    !d.running && {
      id: "bubble", icon: <Mic size={24} />, title: "Speak instead of typing",
      text: <>A mic bubble appears in any text field. Sutra uses Accessibility access only to see that a field is open and type your words in it. It never saves or sends your screen.</>,
      body: d.restricted ? (
        <>
          <div className="actions">
            <button className={`btn${small} primary`} onClick={() => void run(() => dictation.openAppInfo())}>1. Allow in App info</button>
            <button className={`btn${small}`} onClick={() => void run(() => dictation.openAccessibility())}>2. Agree and turn on</button>
          </div>
          <p className="dict-hint">In App info, tap ⋮ then “Allow restricted settings”. If ⋮ isn't there, do step 2 first, then come back. In step 2, leave the “shortcut” off.</p>
        </>
      ) : (
        <>
          <div className="actions"><button className={`btn${small} primary`} onClick={() => void run(() => dictation.openAccessibility())}>Agree and turn on</button></div>
          <p className="dict-hint">Choose “Sutra voice typing” and turn on the top switch. Leave its “shortcut” off.</p>
        </>
      ),
    },
    !d.hasKey && {
      id: "key", icon: <KeyRound size={24} />, title: "Add your Deepgram key",
      text: <>Deepgram turns what you dictate into text. Get a key at console.deepgram.com. It stays encrypted on this phone.</>,
      body: (
        <form className="dict-key" onSubmit={(e) => { e.preventDefault(); if (key.trim()) void saveKey(); }}>
          <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste your key" aria-label="Deepgram API key" autoComplete="off" autoCapitalize="off" spellCheck={false} />
          <button className={`btn${small} primary`} disabled={busy || !key.trim()}>{busy ? "Checking…" : "Save"}</button>
        </form>
      ),
    },
    !d.mic && {
      id: "mic", icon: <Mic size={24} />, title: "Allow the microphone", text: <>So Sutra can hear you when you tap the bubble.</>,
      body: <div className="actions"><button className={`btn${small} primary`} onClick={() => void askMic()}>Allow microphone</button></div>,
    },
    // Last, and not needed to finish: without it many phones stop the bubble after a while.
    !d.battery && {
      id: "battery", icon: <BatteryFull size={24} />, title: "Keep it running",
      text: <>Battery saving can stop Sutra and turn voice typing off. Let it run in the background.</>,
      body: (
        <>
          <div className="actions"><button className={`btn${small} primary`} onClick={() => void run(() => dictation.askBattery())}>Allow</button></div>
          {onSkipBattery && <button type="button" className="set-disclosure phone-skip" onClick={onSkipBattery}>Skip</button>}
        </>
      ),
    },
  ].filter((x) => !!x);

  return (
    <div className={`dict-setup${one ? " one" : ""}`}>
      {(one ? steps.slice(0, 1) : steps).map((x) => (
        <section key={x.id} className="dict-step">
          {one && <div className="hero-mark">{x.icon}</div>}
          {one ? <h1 className="hero-title">{x.title}</h1> : <b>{x.title}</b>}
          <p className={one ? "hero-text" : "rr-note"}>{x.text}</p>
          {x.body}
        </section>
      ))}
      {!steps.length && <p className="rr-note"><Check size={13} /> All set. Open any text field and tap the mic bubble.</p>}
      {err && <p className="rr-err" role="alert">{err}</p>}
    </div>
  );
}

const LESSONS = [
  {
    title: "Tap to talk", say: "Kal milte hain, around five",
    how: "Tap the box, then the mic bubble. Speak, then tap ✓.",
  },
  {
    title: "Hold to talk", say: "I'm on my way",
    how: "Hold the bubble, speak, and let go.",
  },
  {
    title: "Say it, get it formatted", say: "Rahul at the rate gmail dot com",
    how: "Emails, links and code come out the way you'd type them.",
  },
] as const;

/** What people can say, and what it becomes (android/…/SpokenFormat.java, DictationText.java). */
const SHORTHAND = [
  ["rahul at the rate gmail dot com", "rahul@gmail.com"],
  ["github dot com slash sutra", "github.com/sutra"],
  ["new line", "starts a new line"],
  ["bullet point fix login", "• Fix login"],
  ["snake case user id", "user_id"],
  ["camel case user id", "userId"],
  ["back tick npm install back tick", "`npm install`"],
  ["hashtag launch", "#launch"],
] as const;

export function ShorthandList({ first }: { first?: number }) {
  return (
    <dl className="dict-short">
      {SHORTHAND.slice(0, first).map(([say, get]) => <div key={say}><dt>“{say}”</dt><dd>{get}</dd></div>)}
    </dl>
  );
}

/** Learn it by doing it: three short tries with the real bubble. Part of the first run. */
export function DictationLesson({ onDone, doneLabel }: { onDone: () => void; doneLabel: string }) {
  const [step, setStep] = useState(0);
  const [text, setText] = useState("");
  const [tried, setTried] = useState(false);
  const l = LESSONS[step];
  const last = step === LESSONS.length - 1;
  // Voice typing puts in a phrase at once; the keyboard, a letter or a word.
  const change = (v: string) => { if (v.length - text.length >= 6) setTried(true); setText(v); };
  const next = () => { if (last) onDone(); else { setStep(step + 1); setText(""); setTried(false); } };
  return (
    <div className="dict-lesson">
      <div className="hero-mark"><Mic size={24} /></div>
      <h1 className="hero-title">{l.title}</h1>
      <p className="hero-text">{l.how}</p>
      <textarea className="dict-area" key={step} rows={2} value={text} onChange={(e) => change(e.target.value)} placeholder={`Tap here, then say “${l.say}”`} aria-label={`${l.title}: practice box`} />
      <p className="dict-tried" role="status">{tried ? <><Check size={14} /> That's it.</> : null}</p>
      {step === 0 && (
        <ul className="dict-legend" aria-label="The buttons while you talk">
          <li><span className="dl-ic dark"><X size={15} /></span>Cancel</li>
          <li><span className="dl-ic wave" aria-hidden>{[5, 9, 14, 9, 5].map((h, i) => <i key={i} style={{ height: h }} />)}</span>Hearing you</li>
          <li><span className="dl-ic mint"><Check size={15} /></span>Type it</li>
        </ul>
      )}
      {step === 1 && <p className="dict-hint">In the way? Drag it aside, or drop it at the bottom to hide it for 10 minutes.</p>}
      {last && <ShorthandList first={4} />}
      <div className="actions"><button className={`btn${tried || last ? " primary" : ""}`} onClick={next}>{last ? doneLabel : tried ? "Next" : "Skip"}</button></div>
      <div className="dict-dots" role="img" aria-label={`Step ${step + 1} of ${LESSONS.length}`}>{LESSONS.map((x, i) => <i key={x.title} className={i === step ? "on" : undefined} />)}</div>
    </div>
  );
}

const LANGUAGES = [
  ["hinglish", "Hinglish and English"],
  ["en", "English only"],
] as const;
const SIZES = [[0.85, "Small"], [1, "Normal"], [1.2, "Large"]] as const;

export function DictationSection({ toast }: SectionProps) {
  const { d, setD, refresh } = useDictation();
  const [history, setHistory] = useState<{ at: number; text: string }[]>([]);
  const [tryText, setTryText] = useState("");
  const loadHistory = useCallback(() => { void dictation.history().then((h) => setHistory(h.items)).catch(() => {}); }, []);
  useEffect(() => { loadHistory(); return onDictationMaybeChanged(loadHistory); }, [loadHistory]);
  if (!d) return null;
  if (!d.supported) return <Group><Row title="Voice typing needs Android 8 or newer" /></Group>;

  const set = (patch: DictationPatch) => dictation.set(patch).then(setD).catch((e) => toast(friendlyError(e)));
  const ready = d.running && d.hasKey && d.mic;
  const off = d.running ? null : whyOffText(d.whyOff);

  return (
    <>
      {off && <Group><Row title="Voice typing is off" desc={off} /></Group>}
      {d.shortcut && (
        <Group><Row title="Turn off the floating Sutra logo" desc="It's Android's shortcut, not the mic. Tapping it turns voice typing off. On Sutra's Accessibility page, turn off “Sutra voice typing shortcut”.">
          <button className="btn sm" onClick={() => void dictation.openAccessibility().catch((e) => toast(friendlyError(e)))}>Open</button>
        </Row></Group>
      )}
      {(!ready || !d.battery) && <Group label="Set up"><div className="set-row stack"><DictationSetup onChange={refresh} /></div></Group>}

      <Group label="The bubble" hint="Tap the bubble to talk, then ✓ to type it or ✕ to cancel. Or hold it, speak, and let go. Drag the bubble to move it, or to the bottom to hide it for 10 minutes.">
        <SwitchRow title="Show the bubble" desc="When a text field and the keyboard are open." checked={d.enabled} onChange={(v) => void set({ enabled: v })} />
        {d.snoozed && <Row title="Hidden for a few minutes" desc="You dragged it away."><button className="btn sm" onClick={() => void set({ snoozed: false })}>Show now</button></Row>}
        <Row title="Language" desc="Hindi is written in English letters.">
          <select className="dict-select" value={d.language} aria-label="Language" onChange={(e) => void set({ language: e.target.value })}>
            {LANGUAGES.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </Row>
        <Row title="Size">
          <select className="dict-select" value={SIZES.find(([s]) => Math.abs(s - d.size) < 0.05)?.[0] ?? 1} aria-label="Bubble size" onChange={(e) => void set({ size: Number(e.target.value) })}>
            {SIZES.map(([s, name]) => <option key={s} value={s}>{name}</option>)}
          </select>
        </Row>
        {ready && (
          <Row title="Try it" className="stack">
            <textarea className="dict-area" rows={2} value={tryText} onChange={(e) => { setTryText(e.target.value); loadHistory(); }} placeholder="Tap here, then tap the mic bubble" aria-label="Try voice typing" />
          </Row>
        )}
      </Group>

      <Group label="If it keeps turning off" hint={keepRunningSteps(d.brand)}>
        <SwitchRow title="Stay on when I clear all apps" desc="Shows a small, silent notification while voice typing is on." checked={d.stayOn} onChange={(v) => void set({ stayOn: v })} />
        <Row title="Let Sutra keep running" desc={d.battery ? "Battery saving is off for Sutra. Your phone may have its own switches too:" : "Your phone may be stopping Sutra to save battery."}>
          <button className="btn sm" onClick={() => void dictation.openAppInfo().catch((e) => toast(friendlyError(e)))}>App info</button>
        </Row>
      </Group>

      {d.running && (
        <Group label="Payments and banking" hint={d.fromPlay ? "Usually not needed for the Play Store version. Turn it on if a bank or UPI app complains." : "Many bank and UPI apps stop working while an app from outside the Play Store has Accessibility access."}>
          <SwitchRow title="Turn off in payment apps" desc="The bubble switches itself off when a bank or UPI app opens. You then turn it on again in Android's settings, each time." checked={d.offInPayApps} onChange={(v) => void set({ offInPayApps: v })} />
          <Row title="Turn off now" desc="If a payment app still complains.">
            <button className="btn sm" onClick={() => void dictation.turnOff().then((s) => { setD(s); toast("The bubble is off"); }).catch((e) => toast(friendlyError(e)))}>Turn off</button>
          </Row>
        </Group>
      )}

      <Group label="Say it, get it formatted"><div className="set-row stack"><ShorthandList /></div></Group>

      <Group label="Your words" hint="One per line. Names and terms Deepgram should spell your way.">
        <div className="set-row stack">
          <WordsField value={d.words} onSave={(words) => void set({ words }).then(() => toast("Saved"))} />
        </div>
      </Group>

      <SnippetsGroup snippets={d.snippets} onSave={(snippets) => void set({ snippets })} />

      <Group label="History" hint="The last 50 things you dictated, encrypted on this phone. Audio is never saved.">
        <SwitchRow title="Keep history" checked={d.keepHistory} onChange={(v) => { if (!v) setHistory([]); void set({ keepHistory: v }); }} />
        {history.map((h, i) => (
          <Row key={`${h.at}-${i}`} title={<span className="dict-said">{h.text}</span>} desc={new Date(h.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}>
            <button className="icon-btn ghost sm" aria-label="Copy" onClick={() => void copy(h.text).then((ok) => toast(ok ? "Copied" : "Couldn't copy"))}><Copy size={15} /></button>
          </Row>
        ))}
        {history.length > 0 && (
          <Row title="Clear history"><button className="btn sm danger" onClick={() => void dictation.clearHistory().then(() => setHistory([]))}><Trash2 size={14} /> Clear</button></Row>
        )}
      </Group>

      {d.hasKey && (
        <Group label="Deepgram">
          <Row title="Your key is saved" desc="Encrypted on this phone.">
            <button className="btn sm danger" onClick={() => void dictation.setKey({ key: "" }).then(setD).catch((e) => toast(friendlyError(e)))}>Remove</button>
          </Row>
        </Group>
      )}
    </>
  );
}

function WordsField({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [text, setText] = useState(value);
  return (
    <>
      <textarea className="dict-area" rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder={"Rekvon\nstandup"} aria-label="Your words, one per line" autoCapitalize="off" />
      {text !== value && <div className="actions"><button className="btn sm primary" onClick={() => onSave(text)}>Save</button></div>}
    </>
  );
}

function SnippetsGroup({ snippets, onSave }: { snippets: Snippet[]; onSave: (s: Snippet[]) => void }) {
  const [say, setSay] = useState("");
  const [type, setType] = useState("");
  const add = () => {
    const s = say.trim();
    onSave([...snippets.filter((x) => x.say.toLowerCase() !== s.toLowerCase()), { say: s, type }]);
    setSay("");
    setType("");
  };
  return (
    <Group label="Snippets" hint="Say a short phrase and Sutra types the longer text, like “my address”.">
      {snippets.map((s) => (
        <Row key={s.say} title={`“${s.say}”`} desc={s.type}>
          <button className="icon-btn ghost sm" aria-label={`Delete “${s.say}”`} onClick={() => onSave(snippets.filter((x) => x !== s))}><Trash2 size={15} /></button>
        </Row>
      ))}
      <form className="set-row stack" onSubmit={(e) => { e.preventDefault(); if (say.trim() && type.trim()) add(); }}>
        <div className="set-field"><input value={say} onChange={(e) => setSay(e.target.value)} placeholder="When I say…" aria-label="When I say" /></div>
        <textarea className="dict-area" rows={2} value={type} onChange={(e) => setType(e.target.value)} placeholder="Type this" aria-label="Type this" />
        <div className="actions"><button className="btn sm" disabled={!say.trim() || !type.trim()}><Plus size={14} /> Add</button></div>
      </form>
    </Group>
  );
}
