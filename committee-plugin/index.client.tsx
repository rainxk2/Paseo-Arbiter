import type { PluginClientContext } from "@getpaseo/plugin/client";
import { MainSurface } from "./client/main";

export default function contribute(client: PluginClientContext) {
  client.addSurface("main", MainSurface);
  client.addSidebarItem({
    id: "main",
    title: "Committee",
    icon: "Scale",
    surface: "main",
  });
  client.addCommandCenterItem({
    id: "open-committee",
    title: "Open Committee",
    icon: "Scale",
    context: "global",
    onSelect({ openSurface }) {
      openSurface("main");
    },
  });
  return () => {};
}
