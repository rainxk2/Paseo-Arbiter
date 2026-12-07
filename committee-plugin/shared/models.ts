// How a model's name reads on screen. Shared by the Arbiter panel and the Group Chat backend.

const capital = (w: string) => (w ? w[0].toUpperCase() + w.slice(1) : w);

// The name a person reads, with its version: "claude-opus-5-5" is Opus 5.5, "gpt-6.2-astra" is
// Astra 6.2, "gpt-6-luna" is Luna 6.0, "gemini-4-neon" is Gemini 4 Neon. The config keeps its ids;
// only the label changes.
export function modelName(m: { model: string; key: string }): string {
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-\d{8})?$/.exec(m.model);
  if (claude) return `${capital(claude[1])} ${claude[2]}.${claude[3] ?? "0"}`;
  const gpt = /^gpt-(\d+)(?:\.(\d+))?-([a-z]+)$/.exec(m.model);
  if (gpt) return `${capital(gpt[3])} ${gpt[1]}.${gpt[2] ?? "0"}`;
  const gemini = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)$/.exec(m.model);
  if (gemini) return `Gemini ${gemini[1]} ${capital(gemini[2])}`;
  return capital(m.model.replace(/\[.*\]$/, "")) || capital(m.key);
}
