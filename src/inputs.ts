// Action inputs that are switches: "true" or "false", in any case, spaces trimmed. Anything
// else is an error, so a typo can never quietly turn a safety check off.
export function parseSwitch(name: string, value: string, fallback: boolean): boolean {
  const v = value.trim().toLowerCase();
  if (v === "") return fallback;
  if (v === "true") return true;
  if (v === "false") return false;
  throw new Error(`${name} must be true or false, got '${value.trim()}'`);
}
