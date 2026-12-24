// Full-screen camera sheet that reads the pairing QR shown on the computer. Tries the platform's
// BarcodeDetector first and jsQR on the same frame when that finds nothing: on some phones BarcodeDetector
// says it reads QR codes and then never returns one.
import { useEffect, useRef, useState, type TouchList } from "react";
import { createPortal } from "react-dom";
import { X, ZoomIn, ZoomOut } from "lucide-react";
import { PAIR_LINK_PREFIX } from "../../shared/pairing/protocol";

type Detect = (c: HTMLCanvasElement) => Promise<string | null>;

const MIN_ZOOM = 1, MAX_ZOOM = 6;
/** Phones open their widest view, where a code on a monitor is tiny. */
const START_ZOOM = 2;
const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/** The middle 1/zoom of the picture, at most 1000 px on the long side: plenty for a pairing QR, and fast. */
export function cropFor(w: number, h: number, zoom: number): { x: number; y: number; w: number; h: number; outW: number; outH: number } {
  const cw = w / zoom, ch = h / zoom, scale = Math.min(1, 1000 / Math.max(cw, ch));
  return { x: (w - cw) / 2, y: (h - ch) / 2, w: cw, h: ch, outW: Math.round(cw * scale), outH: Math.round(ch * scale) };
}

async function makeDetector(): Promise<Detect> {
  let native: Detect | null = null;
  const BD = (globalThis as any).BarcodeDetector;
  if (BD) {
    try {
      const formats: string[] | undefined = await BD.getSupportedFormats?.();
      if (!formats || formats.includes("qr_code")) {
        const d = new BD({ formats: ["qr_code"] });
        native = async (c) => ((await d.detect(c)) as { rawValue?: string }[])[0]?.rawValue ?? null;
      }
    } catch { /* jsQR alone */ }
  }
  const { default: jsQR } = await import("jsqr");
  return async (c) => {
    const hit = await native?.(c).catch(() => null);
    if (hit) return hit;
    const img = c.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, c.width, c.height);
    return jsQR(img.data, img.width, img.height, { inversionAttempts: "attemptBoth" })?.data ?? null;
  };
}

function cameraError(e: unknown): string {
  const name = (e as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "Sutra can't use the camera. Allow it in your phone's Settings → Apps → Sutra → Permissions, or paste the pairing link instead.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No camera found. Paste the pairing link instead.";
  return "The camera couldn't start. Paste the pairing link instead.";
}

export function QrScanner({ onCode, onClose }: { onCode: (text: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  // Until the first frame, a WebView draws its own "can't play" placeholder: keep the video hidden till then.
  const [live, setLive] = useState(false);
  // Zooming crops the picture (what's shown and what's read), so it works on every phone and browser; the
  // camera is asked for full HD so there's detail to zoom into.
  const [zoom, setZoom] = useState(START_ZOOM);
  const zoomNow = useRef(zoom);
  zoomNow.current = zoom;
  const pinch = useRef<{ gap: number; zoom: number } | null>(null);
  const gap = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const done = useRef(onCode);
  done.current = onCode;

  useEffect(() => {
    let alive = true;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
        if (!alive) return;
        const v = video.current!;
        v.srcObject = stream;
        await v.play();
        const detect = await makeDetector();
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        const tick = async () => {
          if (!alive) return;
          let text: string | null = null;
          if (v.videoWidth && ctx) {
            const c = cropFor(v.videoWidth, v.videoHeight, zoomNow.current);
            canvas.width = c.outW;
            canvas.height = c.outH;
            ctx.drawImage(v, c.x, c.y, c.w, c.h, 0, 0, c.outW, c.outH);
            text = await detect(canvas).catch(() => null);
          }
          if (!alive) return;
          if (text && text.includes(PAIR_LINK_PREFIX)) { done.current(text); return; }
          if (text) setHint("That isn't a Sutra pairing code — scan the one in Settings → Phones on your computer.");
          timer = setTimeout(() => void tick(), 180);
        };
        void tick();
      } catch (e) {
        if (alive) setError(cameraError(e));
      }
    })();
    return () => {
      alive = false;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  // Portalled so no animated ancestor can clip the full-screen sheet.
  return createPortal(
    <div className="qr-sheet" role="dialog" aria-modal="true" aria-label="Scan pairing code"
      onTouchStart={(e) => { if (e.touches.length === 2) pinch.current = { gap: gap(e.touches), zoom }; }}
      onTouchMove={(e) => { if (pinch.current && e.touches.length === 2) setZoom(clampZoom(pinch.current.zoom * gap(e.touches) / pinch.current.gap)); }}
      onTouchEnd={() => { pinch.current = null; }}>
      <video ref={video} className="qr-video" style={{ transform: `scale(${zoom})`, opacity: live ? 1 : 0 }} onPlaying={() => setLive(true)} playsInline muted />
      <div className="qr-frame" aria-hidden="true" />
      <button className="icon-btn qr-close" onClick={onClose} aria-label="Close"><X size={20} /></button>
      {live && !error && (
        <div className="qr-zoom">
          <button className="icon-btn" onClick={() => setZoom((z) => clampZoom(z - 0.5))} disabled={zoom <= MIN_ZOOM} aria-label="Zoom out"><ZoomOut size={20} /></button>
          <input type="range" min={MIN_ZOOM} max={MAX_ZOOM} step={0.1} value={zoom} onChange={(e) => setZoom(Number(e.target.value))} aria-label="Zoom" aria-valuetext={`${zoom.toFixed(1)} times`} />
          <button className="icon-btn" onClick={() => setZoom((z) => clampZoom(z + 0.5))} disabled={zoom >= MAX_ZOOM} aria-label="Zoom in"><ZoomIn size={20} /></button>
        </div>
      )}
      <p className="qr-text">{error ?? hint ?? (live ? "Point your camera at the code on your computer: Settings → Phones." : "Starting the camera…")}</p>
    </div>,
    document.body,
  );
}
