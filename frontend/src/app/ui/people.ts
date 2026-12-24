// PURE helpers for showing people: initials and a stable, muted colour per person. Tested in
// __tests__/uiPeople.test.ts.

/** Muted hues that read on both the dark and the light theme (text is drawn in the hue, on a 14% wash). */
export const PERSON_COLORS = ["#6f8fd8", "#c98a5e", "#5fa39a", "#9b80c9", "#b59a52", "#c07a98", "#5f9fb5", "#7fa36a"] as const;

export function personColor(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return PERSON_COLORS[h % PERSON_COLORS.length];
}

/** "Farha Khan" → "FK", "aditya" → "A", "Speaker 2" → "S2", "" → "?". */
export function initials(name: string): string {
  const words = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  const first = [...words[0]][0] ?? "";
  if (words.length === 1) return first.toUpperCase();
  const last = words[words.length - 1];
  const second = /^\d+$/.test(last) ? last : [...last][0] ?? "";
  return (first + second).toUpperCase().slice(0, 3);
}
