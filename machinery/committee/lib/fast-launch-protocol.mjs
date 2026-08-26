// Shared wire protocol for failures emitted by the in-runtime launch-bridge entry.
//
// Keep this in a dependency-free module so the ordinary launcher and the Electron/Node entry
// cannot silently drift to different protocol markers or framings.
export const FAST_LAUNCH_ERROR = "FAST_LAUNCH_ERROR";

/**
 * Frame one bridge failure as exactly one stderr line.
 *
 * The wire is line-oriented but a daemon rejection is not: a pretty-printed validation-issues
 * Error puts "[" on its first line, and a raw write once truncated the whole rejection to that one
 * character. JSON string encoding turns every newline, tab, and carriage return into two-character
 * escapes, so the full message survives the line however it is shaped.
 */
export function encodeBridgeFailure(reason, message) {
  return `${FAST_LAUNCH_ERROR}\t${reason}\t${JSON.stringify(String(message))}\n`;
}

/**
 * Decode the message field of a bridge failure line.
 *
 * A field written by encodeBridgeFailure starts with a quote and JSON-parses; anything else is an
 * old-format raw message from a mirror that predates the codec, kept readable so a mixed deploy
 * degrades to the old first-line behavior instead of parsing nothing.
 */
export function decodeBridgeFailureMessage(field) {
  const text = String(field ?? "");
  if (text.startsWith('"')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* an old-format raw message that merely begins with a quote */
    }
  }
  return text;
}
