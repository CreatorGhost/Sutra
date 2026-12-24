# Local AI in Sutra

In the desktop app everything runs on your own computer — nothing goes through the Sutra cloud.
Choose the engines in **Settings → Intelligence** (first launch asks the same questions).

| Job | How it runs on desktop |
|---|---|
| **Transcription + speakers** | Always on this computer: sherpa-onnx in an Electron utility process, with a model picked for your machine (default **Qwen3-ASR 0.6B**). whisper.cpp is an optional extra engine. |
| **Notes, minutes, clean-up, translation, Ask** | The agent CLI you already pay for: **Claude Code**, **Codex**, **Cursor Agent**, **Gemini CLI**, **Grok**, **Droid**, **Command Code**, **OpenCode** or **Antigravity** (`agy`, for a Google AI plan). No API keys. |

On the phone/web app (no agent CLIs there) both run through the Sutra cloud — or, when the phone is
paired with your Mac, through the Mac (see `docs/RELAY.md`).

## Local speech-to-text: models researched

Sutra's quality bar is Hindi–English code-switching (Hinglish), which rules out English-only models as the default.

| Model | Size | Languages | Speed on Apple Silicon | Hinglish | Verdict |
|---|---|---|---|---|---|
| **Whisper large-v3-turbo (q5_0)** | 574 MB | 99 | fast (~6× large-v3) | good | Was the first default; Qwen3-ASR 0.6B (sherpa-onnx) now is. |
| Whisper large-v3-turbo | 1.6 GB | 99 | fast | good | Full-precision Turbo. |
| Whisper large-v3 (q5_0 / full) | 1.1 / 3.1 GB | 99 | slow | best | Most accurate; for Pro/Max chips. |
| Whisper medium / small | 1.5 GB / 488 MB | 99 | medium / very fast | fair / weak | For older machines. |
| Whisper base.en | 148 MB | English | instant | — | Testing only. |
| distil-whisper large-v3 / v3.5 | ~1.5 GB | English | very fast | — | English-only. Not offered. |
| NVIDIA Parakeet TDT 0.6B v2 / v3 | ~1.2 GB | En / 25 European | fastest, top English WER | no Hindi | whisper.cpp gained a `parakeet-cli` (confirmed in its current source), but its output lacks timestamps. It's a candidate for an English-only "fast" option later. |
| NVIDIA Canary 1B / 1B-flash | ~2 GB | En/De/Es/Fr | fast | no | Not a fit. |
| Moonshine tiny / base | 27–60 MB | English | real-time on CPU | no | Good for live captions, not notes. |
| AI4Bharat IndicConformer / IndicWhisper | 0.6–1.5 GB | 22 Indic | medium | strong Hindi | Worth evaluating for Hinglish via sherpa-onnx or NeMo. No whisper.cpp build yet. |

**Runtimes:**
- **sherpa-onnx** — the default (`sherpa-onnx-node`): VAD → speaker diarization (pyannote segmentation + speaker embeddings) → ASR, all in-process. Runs Qwen3-ASR, Whisper, Parakeet and Omnilingual models; no Python.
- **whisper.cpp** — optional (`brew install whisper-cpp`); its ggml models (incl. a Hinglish fine-tune) appear in Settings when `whisper-cli` is installed.
- Not used: MLX-Whisper and faster-whisper (Python), WhisperKit (Swift/CoreML only), transformers.js (slower in the renderer).

**How it runs:**
- Models download on demand into the app's data folder (`~/Library/Application Support/Sutra/sherpa/…` on a Mac). The model list recommends one for your chip and memory.
- Each ~90 s window is transcribed in memory; when an engine needs a file (whisper.cpp), it is a 16 kHz WAV in a private `0700` temp folder, **deleted as soon as the call returns**. Raw audio is never kept.
- Meeting capture keeps **you** (mic) and **everyone else** (call audio) on separate channels; the call channel is diarized into speakers, and per-turn voiceprints keep them consistent across the meeting and later meetings.
- Hindi can be written in Roman (Hinglish) or Devanagari script.

## Agent CLIs for notes and Q&A

Each call runs in a fresh, empty temp folder with tools off (or the agent's read-only mode), one at a
time, with a timeout. The prompt goes on stdin (or the ACP prompt). Replies are checked against the
expected JSON schema, with one retry.

| Agent | How Sutra drives it | Structured output |
|---|---|---|
| Claude Code | `claude -p --output-format json --tools "" --disable-slash-commands --permission-mode dontAsk --no-session-persistence [--model M] --json-schema <schema>` | enforced by the CLI |
| Codex | `codex exec --skip-git-repo-check --ephemeral -s read-only -o <file> [--output-schema <file>] [-m M] -` | enforced by the CLI |
| Gemini CLI | `gemini -p "" --output-format json --approval-mode plan --skip-trust [-m M]` | schema in the prompt, validated |
| Command Code | `command-code -p --output-format json --skip-onboarding --no-auto-update --no-session [--model M]` | schema in the prompt, validated |
| OpenCode | `opencode run --format json --pure --agent build --title Sutra [-m provider/model]`, prompt on stdin, with `OPENCODE_PERMISSION` / `OPENCODE_CONFIG_CONTENT` denying every tool (see below) | schema in the prompt, validated |
| Antigravity | `agy --input-format stream-json --output-format stream-json --sandbox --disable-slash-commands --settings <read-only JSON, see below> [--model M] [--json-schema <file>]`, the prompt on stdin as one `{"event":"user",…}` line | enforced by the CLI |
| Cursor Agent | **ACP**: `cursor-agent acp` → `initialize` → `authenticate cursor_login` → `session/new` → mode `ask` → model → `session/prompt` | schema in the prompt, validated |
| Grok | **ACP**: `grok agent --no-leader [-m M] stdio` | schema in the prompt, validated |
| Droid | **ACP**: `droid exec --output-format acp` | schema in the prompt, validated |

**OpenCode stays read-only.** The user's own OpenCode config may allow edits and shell commands, so every
run carries its own permissions merged over it: `OPENCODE_CONFIG_CONTENT` denies `edit`/`write`/`bash`/
`webfetch`, pins the built-in `build` agent's permissions, turns sharing and auto-update off and switches
the user's MCP servers off by name; `OPENCODE_PERMISSION`, applied after every config file, ends in
`"*": "deny"` (OpenCode takes the last matching rule). `--pure` skips external plugins, and
`OPENCODE_DISABLE_PROJECT_CONFIG` / `OPENCODE_DISABLE_CLAUDE_CODE` keep stray `opencode.json` files and
`~/.claude` instructions out. Never `--auto`: anything it asks for is auto-rejected. No provider signed in
is "unknown", not signed out — OpenCode's free `opencode/*` models need no account.

**Antigravity stays read-only.** `agy -p` only takes the prompt as an argument (too long for Linux's
128 KB argument or Windows' 32K command line), so Sutra uses its stream-json input on stdin; the run ends
when stdin closes. Headless runs otherwise start in Auto mode (edits and safe commands without asking), so
`--settings` (merged over the user's settings.json) pins the default mode (`agentMode: ""`, which asks — and
in a headless run refuses — before any edit or command), puts a saved "always proceed" back to
`request-review`, and denies `command(*)`, `write_file(*)`, `read_url(*)`, `execute_url(*)` and `mcp(*)`
(deny beats allow); `--sandbox` keeps the terminal sandboxed. Never `--dangerously-skip-permissions`, and
not `--mode plan` (a `/plan` prompt prefix, which `--disable-slash-commands` switches off). Asking about a
project adds `read_file(<folder>)` allow rules instead of `--add-dir`, so the project's `.agents` config
never loads. The user's own hooks, plugins and MCP servers still start (agy has no per-run switch; MCP
tool calls are denied). Each run's conversation is deleted afterwards (`agy conversations clean --yes <id>`),
like Claude's `--no-session-persistence`. Sign-in comes from `agy login --status` (1.5.28+; older: whether
`agy usage` works), models from `agy models`, and the weekly / 5-hour quota left from `agy usage --json`,
shown next to the account.

**Fallbacks.** An engine's own failure (not installed, signed out, out of quota, timed out, an empty or
wrong-shaped answer after the retry, an agent error) moves the job to the next engine: for Auto, the next
ready one; for an explicit pick, only the other engines ticked in Settings → Intelligence (no list, no
fallback). Screenshot jobs only go to engines that can see. Main remembers an engine that ran out of
quota, was signed out or timed out for 10 minutes, so queued jobs skip it at once; Refresh in Settings,
or changing the engine/model, forgets that. The answer says which engine wrote it ("Written with Codex —
Claude Code was out of quota"). Jobs queue per engine, one at a time, an Ask ahead of background work.

**Cursor models and context window.** Sutra drives Cursor the way ViewCode does: `initialize` advertises
`clientCapabilities._meta.parameterizedModelPicker`, so the model list is `cursor/list_available_models`
(every model, as bare ids like `claude-opus-5`, with display names), the model is selected by its bare
id, and the context window is set afterwards through the session's `model_config` "Context" option.
The window is the user's choice — **300K (default) or 1M** — in Settings → Intelligence and in the
Ask-bar model picker, for models that offer both. It is saved on the model id in Cursor's own syntax
(`claude-opus-5[context=1m]`), so it follows the model to a paired phone too. A model without a 300K
option (GPT's 272K) gets its nearest window under 300K by default. A Cursor CLI too old for the flag
only accepts the suffixed ids its session lists; Sutra falls back to that form (`resolveAcpModelId`).

- **PATH:** read from your login shell, so CLIs installed with Homebrew, `npm -g` or `~/.local/bin` are found even when Sutra is opened from the Dock. Windows npm `.cmd` launchers are handled without passing text through `cmd.exe`.
- **What the agent does:** extraction (title, summary, decisions, action items, open questions), Detailed notes and Minutes, transcript clean-up (with the project glossary), translation, *Ask about this meeting* and *Ask Sutra*.
- **If the agent fails, everything after transcription stops** (no title, notes or answers) while the transcript itself is fine — check the engine in Settings → Intelligence first.
- **Search:** agents can't produce embeddings, so search is keyword-only (SQLite FTS5).

## Projects and code folders (Ask only)

A project can link the folders where its code lives (project page → **Code → Link a folder**, desktop).

- **Who can open what.** The renderer stores which folders a project links, but the Mac app only ever
  opens folders the user picked in the system folder dialog (`userData/project-folders.json`,
  `electron/projectFolders.ts`). Every read, the AGENTS.md write and an agent's working directory are
  checked against that list; reads are capped and never follow a symlink out of the folder.
- **Linking fills the project.** Sutra reads `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`,
  `.cursor/rules/*`, `.github/copilot-instructions.md`, the README and the manifest. An empty brief is
  filled from them (editable); people and glossary terms are only *suggested* — each is added on a tap.
  **People come from the git history too:** everyone who commits there (`git log -n 3000 --no-merges`,
  hooks/fsmonitor off), most active first, one entry per person across emails, bots left out.
  **Suggest from folder** runs it again.
- **No AGENTS.md / CLAUDE.md?** "Create AGENTS.md" drafts one from the folder plus the project's people
  and glossary; the user edits it, and **Save to folder** creates the file (never overwrites one).
- **Ask reads the code — read-only, and only in Ask.** Asking about a meeting in the project, or Ask
  Sutra with the project selected (the scope chip next to the engine picker, or "Ask about this
  project"), lets the engine read the project's folders. The engine still **runs in Sutra's private empty
  temp dir**, never inside the project, so the repo's own agent config (`.mcp.json`, `.claude/`,
  `.gemini/settings.json`, hooks) never loads. Claude Code gets only `Read,Grep,Glob` (pre-approved) with
  `--add-dir` for every folder and `--strict-mcp-config`; Gemini runs in `plan` mode with
  `--include-directories`; Codex reads by absolute path in its `read-only` sandbox; Cursor/Grok/Droid/
  Command Code get the folder's absolute path in the prompt (Cursor in `ask` mode, tool permissions
  refused). OpenCode gets `read`/`grep`/`glob` back, allowed only inside those folders
  (`external_directory`), `.env` files still closed; everything else stays denied. Antigravity gets
  `read_file(<folder>)` allow rules (not tried live yet). The prompt tells the agent to cite files and never change anything. Notes, minutes and
  clean-up never get the folder. "Let Ask read the code" turns it off per project.
- **Paired phone.** The phone has no folder paths: its question names the project and the meeting
  (uid), and the Mac finds that project's folders in its own database before running the agent.
- **Later:** a one-week copy of each project's brief/people/glossary on the phone, synced from the Mac,
  for answers while the Mac is unreachable. Nothing is stored on a server.

## Meeting chat

Each meeting has a **Chat** tab: the questions asked about it and the answers, saved with the meeting
(`meeting_chat` table, keyed by the meeting's conversation id — so every recording keeps its own chat,
on the device it was asked on; it's in backups and is deleted with the meeting). The last few
exchanges are the context for the next question. Answers render as Markdown (safe: React elements only,
no HTML; links only http(s)/mailto); a file path in an answer opens in Finder when it's in one of the
meeting's project folders.

**Add to notes** keeps an answer in the meeting's notes ("Added to this meeting" on the Notes tab), next
to notes the user writes there. Added items stay when the chat is cleared, are exported with the notes,
and are given to the AI as part of the meeting's record on later questions.


## Notes that see the screen (screenshots + audio)

Settings → General → **Take screenshots during meetings** (desktop, off by default).

- **While recording:** the display stream the recorder already opens for call audio is sampled every 4 s;
  a frame is saved only when the screen changed (mean change on a 64×36 grayscale thumbnail ≥ 3.5%, or
  a still screen re-shot every 5 min; past 400 frames only big changes) as a ≤1600 px JPEG. Mic + call
  audio is recorded as Opus (~32 kbit/s, 10 s chunks). The primary display is captured — Sutra's own pill
  is excluded, but anything else on screen (including notifications) can be.
- **At rest:** `userData/recordings/<session>/`, every file AES-256-GCM with a per-install key sealed in
  the OS keychain (`electron/recordingMedia.ts`). Only the main process reads or writes them.
- **After the meeting:** before the notes are written, the engine gets the timestamped transcript and up
  to 16 screenshots (one per stretch of the meeting, the biggest change in each), decrypted into the run's
  private temp dir (deleted with it). It returns the **screen facts** the transcript doesn't make clear
  (fed into the notes, and into later questions) and the **screenshots worth keeping** (≤ 8, captioned),
  which are copied to `recordings/kept/<meeting>/` and shown under **On screen** in the notes. It's told
  to skip unrelated apps, notifications, private chats and anything with secrets.
  - Claude Code opens the images with its `Read` tool only; Codex takes them as `--image` attachments;
    Gemini reads them in `plan` mode; Antigravity opens them with its `read_file` tool in the run's temp
    dir, its workspace (checked on agy 1.5.28: it read the text off a test image); Cursor/Grok/Droid get ACP image blocks when the agent advertises
    `promptCapabilities.image`. Command Code and OpenCode can't see images (OpenCode's `-f` attaches
    local files as text) — notes then come from the transcript.
  - Checked with the real Claude Code CLI: given a slide, code, a private chat and a blank desktop, it
    kept the slide and the code, skipped the chat and the desktop, and pulled "$1.2M ARR by Sept 30"
    and `MAX_WEBHOOK_RETRIES = 7` — neither said aloud.
- **Confirm:** the meeting shows what's still on the Mac (screenshots, minutes of audio) with **Play
  recording**, **Look again** (re-run, e.g. after switching to an engine that can see) and **Keep notes,
  delete recording**, which deletes the screenshots and audio (kept screenshots stay). Unconfirmed
  recordings are deleted after 7 days; deleting the meeting deletes everything.
