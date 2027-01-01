export const MAX_CHECKS = 8;

/** Returns what to tell the model once it has run too many commands without editing a file, else null. */
export function checkLimit(commandsSinceEdit: number): string | null {
  if (commandsSinceEdit <= MAX_CHECKS) return null;
  return `Not run: ${MAX_CHECKS} commands since the last file edit. Stop running commands. Reply now with what you found, what is still unknown, and one suggested next step, then wait for the user.`;
}
