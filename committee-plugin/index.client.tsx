import type { PluginClientContext } from "@getpaseo/plugin/client";
import { MainSurface } from "./client/main";

export default function contribute(client: PluginClientContext) {
  client.addSurface("main", MainSurface);
  client.addSidebarItem({
    id: "main",
    title: "Arbiter",
    icon: "Scale",
    surface: "main",
  });
  client.addCommandCenterItem({
    id: "open-arbiter",
    title: "Open Arbiter",
    icon: "Scale",
    context: "global",
    onSelect({ openSurface }) {
      openSurface("main");
    },
  });
  return () => {};
}
