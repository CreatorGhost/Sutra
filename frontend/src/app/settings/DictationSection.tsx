// Settings → Voice typing (Android): turn on the mic bubble that types what you say into any app, and the
// words, snippets and history that go with it. DictationSetup is also the first-run checklist's row.
import { useCallback, useEffect, useState } from "react";
import { Check, Copy, ExternalLink, Mic, Plus, Trash2, X } from "lucide-react";
import { dictation, onDictationMaybeChanged, type DictationPatch, type DictationStatus, type Snippet } from "../../lib/dictation";
import { friendlyError } from "../ui";
import { Group, Row, SwitchRow, copy, type SectionProps } from "./kit";
import "./settings.css";

export function useDictation() {
  const [d, setD] = useState<DictationStatus | null>(null);
  const refresh = useCallback(() => { void dictation.status().then(setD).catch(() => {}); }, []);
  useEffect(() => { refresh(); return onDictationMaybeChanged(refresh); }, [refresh]);
  return { d, setD, refresh };
}

/** What's left to do before the bubble works, one step at a time. */
export function DictationSetup({ onChange }: { onChange: () => void }) {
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

  return (
    <div className="dict-setup">
      {!d.running && (
        <div className="dict-step">
          <b>Turn on the bubble</b>
          <p className="rr-note">
            Android calls this Accessibility access. Sutra uses it only to notice that a text field is open and to type your words there.
            It never keeps or sends what's on your screen, and the bubble stays hidden in password and number fields.
          </p>
          {d.restricted ? (
            <>
              <p className="rr-note">Android first blocks this for any app that didn't come from the Play Store, so there's one extra step. You only do it once.</p>
              <ol className="rr-steps">
                <li><span className="rr-n">1</span>Open Sutra's app info, tap ⋮ at the top right and choose “Allow restricted settings”. No ⋮? Try step 2 once, let Android refuse, then come back.</li>
                <li><span className="rr-n">2</span>Open Accessibility, choose “Sutra voice typing” and turn it on.</li>
              </ol>
              <div className="rr-actions">
                <button className="btn sm primary" onClick={() => void run(() => dictation.openAppInfo())}><ExternalLink size={13} /> 1. App info</button>
                <button className="btn sm" onClick={() => void run(() => dictation.openAccessibility())}><ExternalLink size={13} /> 2. Agree and open Accessibility</button>
              </div>
            </>
          ) : (
            <>
              <p className="rr-note">Choose “Sutra voice typing” (often under Installed or Downloaded apps) and turn it on.</p>
              <div className="rr-actions">
                <button className="btn sm primary" onClick={() => void run(() => dictation.openAccessibility())}><ExternalLink size={13} /> Agree and open settings</button>
              </div>
            </>
          )}
        </div>
      )}
      {!d.hasKey && (
        <form className="dict-step" onSubmit={(e) => { e.preventDefault(); if (key.trim()) void saveKey(); }}>
          <b>Add your Deepgram key</b>
          <p className="rr-note">Deepgram turns your speech into text. Make a key at console.deepgram.com and paste it here. It's kept encrypted on this phone, and what you dictate is sent to Deepgram with it.</p>
          <div className="mac-paste">
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Deepgram API key" aria-label="Deepgram API key" autoComplete="off" autoCapitalize="off" spellCheck={false} />
            <button className="btn sm primary" disabled={busy || !key.trim()}>{busy ? "Checking…" : "Save"}</button>
          </div>
        </form>
      )}
      {!d.mic && (
        <div className="dict-step">
          <b>Allow the microphone</b>
          <div className="rr-actions"><button className="btn sm primary" onClick={() => void askMic()}>Allow microphone</button></div>
        </div>
      )}
      {d.running && d.hasKey && d.mic && <p className="rr-note"><Check size={13} /> All set. Open any text field and tap the mic bubble.</p>}
      {err && <p className="rr-err" role="alert">{err}</p>}
    </div>
  );
}

const LESSONS = [
  {
    title: "Tap to talk", say: "Kal milte hain, around five",
    how: "Tap the box so your keyboard opens, then tap the mic bubble. Speak, then tap ✓. Your words are typed for you.",
  },
  {
    title: "Hold to talk", say: "I'm on my way",
    how: "For something short, press and hold the bubble, speak, and let go. No ✓ needed.",
  },
  {
    title: "Say it, get it formatted", say: "Rahul at the rate gmail dot com",
    how: "Sutra writes emails, links and names in code the way you'd type them.",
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

export function ShorthandList() {
  return (
    <dl className="dict-short">
      {SHORTHAND.map(([say, get]) => <div key={say}><dt>“{say}”</dt><dd>{get}</dd></div>)}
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
      <div className="faint">{step + 1} of {LESSONS.length}</div>
      <b>{l.title}</b>
      <p className="rr-note">{l.how}</p>
      <textarea className="dict-area" key={step} rows={2} value={text} onChange={(e) => change(e.target.value)} placeholder={`Tap here, then say “${l.say}”`} aria-label={`${l.title}: practice box`} />
      <p className="dict-tried" role="status">{tried ? <><Check size={14} /> That's it.</> : null}</p>
      {step === 0 && (
        <ul className="dict-legend" aria-label="The buttons while you talk">
          <li><span className="dl-ic dark"><X size={15} /></span>Cancel</li>
          <li><span className="dl-ic wave" aria-hidden>{[5, 9, 14, 9, 5].map((h, i) => <i key={i} style={{ height: h }} />)}</span>Hearing you</li>
          <li><span className="dl-ic mint"><Check size={15} /></span>Type it</li>
        </ul>
      )}
      {step === 1 && <p className="rr-note"><Mic size={13} /> In the way? Drag the bubble anywhere along the edges, or drop it at the bottom to hide it for 10 minutes.</p>}
      {last && <ShorthandList />}
      <div className="rr-actions">
        <button className={`btn${tried ? " primary" : ""}`} onClick={next}>{last ? doneLabel : tried ? "Next" : "Skip this one"}</button>
      </div>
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

  return (
    <>
      {!ready && <Group label="Set up"><div className="set-row stack"><DictationSetup onChange={refresh} /></div></Group>}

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

      {d.running && (
        <Group label="Payments and banking" hint="Many bank and UPI apps stop working while an app from outside the Play Store has Accessibility access.">
          <SwitchRow title="Turn off in payment apps" desc="The bubble switches itself off when one opens, and a notification takes you back to turn it on." checked={d.offInPayApps} onChange={(v) => void set({ offInPayApps: v })} />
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
