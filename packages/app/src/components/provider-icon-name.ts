import {
  BUILTIN_PROVIDER_ICON_NAMES,
  KNOWN_PROVIDER_ICON_NAMES,
} from "@getpaseo/protocol/provider-icon-names";

export type ProviderIconName =
  | { kind: "builtin"; id: string }
  | { kind: "catalog"; id: string }
  | { kind: "svg"; svg: string }
  | { kind: "bot" };

const BUILTIN_PROVIDER_IDS = new Set(BUILTIN_PROVIDER_ICON_NAMES);
const KNOWN_PROVIDER_IDS = new Set(KNOWN_PROVIDER_ICON_NAMES);
/** Marks a stored icon value as "use this base provider's icon" rather than SVG markup. */
export const BASE_PROVIDER_ICON_PREFIX = "base:";

export function resolveProviderIconName(provider: string, iconSvg?: string): ProviderIconName {
  if (BUILTIN_PROVIDER_IDS.has(provider)) {
    return { kind: "builtin", id: provider };
  }
  // A custom profile with no icon of its own borrows the provider it extends.
  if (iconSvg?.startsWith(BASE_PROVIDER_ICON_PREFIX)) {
    const base = iconSvg.slice(BASE_PROVIDER_ICON_PREFIX.length);
    return base && base !== provider ? resolveProviderIconName(base) : { kind: "bot" };
  }
  if (iconSvg) {
    return { kind: "svg", svg: iconSvg };
  }
  if (KNOWN_PROVIDER_IDS.has(provider)) {
    return { kind: "catalog", id: provider };
  }
  return { kind: "bot" };
}
