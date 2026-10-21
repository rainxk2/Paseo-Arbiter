import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { createStore } from "zustand/vanilla";
import { BASE_PROVIDER_ICON_PREFIX } from "@/components/provider-icon-name";

export const providerSnapshotIcons = createStore<ReadonlyMap<string, ReadonlyMap<string, string>>>(
  () => new Map(),
);

export function replaceProviderSnapshotIcons(
  serverId: string,
  entries: readonly Pick<ProviderSnapshotEntry, "provider" | "iconSvg" | "baseProvider">[],
): void {
  const icons = new Map<string, string>();
  for (const entry of entries) {
    if (entry.iconSvg) icons.set(entry.provider, entry.iconSvg);
    else if (entry.baseProvider)
      icons.set(entry.provider, `${BASE_PROVIDER_ICON_PREFIX}${entry.baseProvider}`);
  }
  providerSnapshotIcons.setState((previous) => new Map(previous).set(serverId, icons), true);
}
