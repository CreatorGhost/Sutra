// Window events src/local fires for the UI. Safe outside a DOM (tests, workers): dispatch failures are ignored.

/** The app's "data changed" signal (src/app/events.ts listens for it): the sidebar and an open meeting
 *  reload. Same event name, dispatched here so src/local never imports from src/app. */
export const DATA_CHANGED_EVENT = "sutra:data";

export function emitDataChanged(): void {
  try { window.dispatchEvent(new Event(DATA_CHANGED_EVENT)); } catch { /* non-DOM */ }
}

export function emit(name: string, detail: unknown): void {
  try { window.dispatchEvent(new CustomEvent(name, { detail })); } catch { /* non-DOM */ }
}
