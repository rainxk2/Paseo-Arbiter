// FORK(arbiter): plugin sections at the end of the Project settings screen. Upstream has no such
// extension point; the Arbiter project memory is the one user.
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginProjectSettingsSectionProps } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { withUnistyles } from "react-native-unistyles";
import { SettingsGroup } from "@/components/settings/headings/settings-group";
import { pluginThemeMapping, renderNothing, usePluginItemHost } from "../item-host";
import { PluginEnvironmentProvider } from "../popover";
import { useInstalledPlugins } from "../registry";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import type { InstalledPlugin, PluginProjectSettingsSectionContribution } from "../types";

interface SectionTarget {
  plugin: InstalledPlugin;
  section: PluginProjectSettingsSectionContribution;
}

interface ProjectTarget {
  serverId: string;
  projectId: string;
  repoRoot: string;
}

export function PluginProjectSettingsSections({ serverId, projectId, repoRoot }: ProjectTarget) {
  const installed = useInstalledPlugins();
  const targets = useMemo<SectionTarget[]>(
    () =>
      installed
        .filter((plugin) => plugin.serverId === serverId)
        .flatMap((plugin) =>
          (plugin.projectSettingsSections ?? []).map((section) => ({ plugin, section })),
        ),
    [installed, serverId],
  );
  return targets.map((target) => (
    <ThemedSectionHost
      key={`${target.plugin.id}:${target.section.id}`}
      target={target}
      projectId={projectId}
      repoRoot={repoRoot}
      uniProps={pluginThemeMapping}
    />
  ));
}

function SectionHost({
  target: { plugin, section },
  projectId,
  repoRoot,
  theme,
}: {
  target: SectionTarget;
  projectId: string;
  repoRoot: string;
  theme: PluginTheme;
}) {
  const { environment, props: hostProps } = usePluginItemHost(plugin, theme);
  const props = useMemo<PluginProjectSettingsSectionProps>(
    () => ({ ...hostProps, projectId, repoRoot }),
    [hostProps, projectId, repoRoot],
  );
  const Section = section.Component;
  return (
    <SettingsGroup
      title={plugin.i18n.resolve(section.title, plugin.locale)}
      testID={`plugin-project-section-${plugin.id}-${section.id}`}
    >
      <SurfaceErrorBoundary installation={plugin} Surface={Section} renderError={renderNothing}>
        <PluginEnvironmentProvider environment={environment}>
          <Section {...props} />
        </PluginEnvironmentProvider>
      </SurfaceErrorBoundary>
    </SettingsGroup>
  );
}

const ThemedSectionHost = withUnistyles(SectionHost);
