export type ActualColorTreatment =
  | "filled"
  | "ink_only"
  | "monochrome"
  | "unavailable";
const treatments = new Set(["filled", "ink_only", "monochrome", "unavailable"]);
function readMetadata(prompt: string): Record<string, unknown> | undefined {
  try {
    const raw = JSON.parse(prompt);
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? raw
      : undefined;
  } catch {
    return undefined;
  }
}
/** One outcome per kept design: up to the four quadrants of a sheet (new jobs keep two). */
const MAX_OUTCOMES = 4;
function isAiMetadata(raw: Record<string, unknown>): boolean {
  return raw.mode === "ai" && raw.version === 1;
}
function validCount(count: number): boolean {
  return Number.isInteger(count) && count >= 1 && count <= MAX_OUTCOMES;
}
export function parseActualColorTreatments(
  prompt: string,
): ActualColorTreatment[] | undefined {
  const raw = readMetadata(prompt);
  if (!raw) return undefined;
  const values = raw.optionColorTreatments;
  if (
    !isAiMetadata(raw) ||
    !Array.isArray(values) ||
    !validCount(values.length) ||
    values.some((value) => typeof value !== "string" || !treatments.has(value))
  )
    return undefined;
  return values as ActualColorTreatment[];
}
export function persistActualColorTreatments(
  prompt: string,
  values: readonly ActualColorTreatment[],
): string {
  const raw = readMetadata(prompt);
  if (
    !raw ||
    !isAiMetadata(raw) ||
    !validCount(values.length) ||
    values.some((value) => !treatments.has(value))
  )
    throw new Error("color_outcomes_invalid");
  return JSON.stringify({ ...raw, optionColorTreatments: values });
}
