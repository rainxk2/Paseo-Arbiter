import path from "node:path";
import { PluginIdSchema, } from "@getpaseo/protocol/messages";
import { readPluginManifest } from "./manifest.js";
import { PluginRuntime } from "./runtime.js";
export class PluginService {
    constructor(logger, configStore, runtime = new PluginRuntime(logger)) {
        this.configStore = configStore;
        this.errors = new Map();
        this.listeners = new Set();
        this.lifecycle = Promise.resolve();
        this.globalStartsBlocked = true;
        this.started = false;
        this.logger = logger.child({ module: "plugin-service" });
        this.runtime = runtime;
        this.runtime.subscribe((pluginId, error) => {
            if (error)
                this.errors.set(pluginId, error);
            this.notify(pluginId);
        });
    }
    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    bindPaseoSessionHost(sessionHost) {
        this.runtime.bindPaseoSessionHost(sessionHost);
    }
    async start() {
        if (this.started)
            return;
        this.started = true;
        const config = this.configStore.get();
        this.globalStartsBlocked = config.pluginsEnabled !== true;
        if (config.pluginsEnabled === true) {
            for (const [pluginId, source] of Object.entries(config.plugins ?? {})) {
                if (source.enabled === false)
                    continue;
                await this.startConfigured(pluginId);
                this.notify(pluginId);
            }
        }
        this.configStore.onFieldChange("pluginsEnabled", (value) => {
            this.handleGlobalSwitch(value === true);
        });
    }
    listPlugins() {
        const config = this.configStore.get();
        const running = new Set(this.runtime.catalog().map((plugin) => plugin.id));
        return Object.entries(config.plugins ?? {})
            .map(([id, source]) => {
            const enabled = source.enabled !== false;
            if (!enabled || config.pluginsEnabled !== true) {
                return { id, path: source.path, enabled, status: "disabled" };
            }
            const error = this.errors.get(id);
            const item = {
                id,
                path: source.path,
                enabled,
                status: running.has(id) ? "running" : "failed",
            };
            if (error)
                item.error = error;
            return item;
        })
            .sort((left, right) => left.id.localeCompare(right.id));
    }
    getLogs(pluginId) {
        this.requireSource(pluginId);
        return this.runtime.getLogs(pluginId);
    }
    catalog() {
        return this.runtime.catalog();
    }
    async installDirectory(input) {
        return this.enqueue(async () => {
            const directory = path.resolve(input.path);
            const manifest = await readPluginManifest(directory);
            const pluginId = PluginIdSchema.parse(input.id ?? manifest.id);
            if (this.configStore.get().plugins?.[pluginId]) {
                throw new Error(`Plugin ID "${pluginId}" is already configured; choose another ID with --id`);
            }
            const sources = {
                ...this.configStore.get().plugins,
                [pluginId]: { source: "directory", path: directory, enabled: true },
            };
            this.configStore.patch({ plugins: sources });
            if (this.canPublish(pluginId))
                await this.startConfigured(pluginId);
            this.notify(pluginId);
            const installed = this.requireItem(pluginId);
            if (installed.status === "failed") {
                throw new Error(installed.error ?? `Plugin failed to start: ${pluginId}`);
            }
            return installed;
        });
    }
    async inspectDirectory(configuredPath) {
        return readPluginManifest(path.resolve(configuredPath));
    }
    async reloadPlugin(pluginId) {
        return this.enqueue(async () => {
            const source = this.requireEnabledSource(pluginId);
            if (this.configStore.get().pluginsEnabled !== true) {
                throw new Error("Plugins are globally disabled");
            }
            this.errors.delete(pluginId);
            await this.runtime.stopPluginById(pluginId);
            await this.startExplicit(pluginId, source.path);
            this.notify(pluginId);
            return this.requireItem(pluginId);
        });
    }
    async enablePlugin(pluginId) {
        const source = this.requireSource(pluginId);
        this.patchSource(pluginId, { ...source, enabled: true });
        this.errors.delete(pluginId);
        return this.enqueue(async () => {
            const current = this.requireSource(pluginId);
            if (current.enabled !== false && this.configStore.get().pluginsEnabled === true) {
                await this.startExplicit(pluginId, current.path);
            }
            this.notify(pluginId);
            return this.requireItem(pluginId);
        });
    }
    async disablePlugin(pluginId) {
        const source = this.requireSource(pluginId);
        this.patchSource(pluginId, { ...source, enabled: false });
        const stopping = this.runtime.stopPluginById(pluginId);
        return this.enqueue(async () => {
            await stopping;
            this.errors.delete(pluginId);
            this.notify(pluginId);
            return this.requireItem(pluginId);
        });
    }
    async removePlugin(pluginId) {
        this.requireSource(pluginId);
        const stopping = this.runtime.stopPluginById(pluginId);
        const sources = { ...this.configStore.get().plugins };
        delete sources[pluginId];
        this.configStore.patch({ plugins: sources });
        await this.enqueue(async () => {
            await stopping;
            this.runtime.clearLogs(pluginId);
            this.errors.delete(pluginId);
            this.notify(pluginId);
        });
    }
    invokePluginRpc(pluginId, method, input) {
        return this.runtime.invoke(pluginId, method, input);
    }
    async stopAllPlugins() {
        this.globalStartsBlocked = true;
        const stopping = this.runtime.stopAll();
        await this.enqueue(async () => {
            await stopping;
            await this.runtime.stopAll();
        });
    }
    handleGlobalSwitch(enabled) {
        if (!enabled) {
            this.globalStartsBlocked = true;
            const stopping = this.runtime.stopAll();
            for (const id of Object.keys(this.configStore.get().plugins ?? {}))
                this.notify(id);
            void this.enqueue(async () => {
                await stopping;
            }).catch((error) => this.logger.error({ err: error }, "Failed to disable plugins"));
            return;
        }
        void this.enqueue(async () => {
            this.globalStartsBlocked = false;
            for (const [pluginId, source] of Object.entries(this.configStore.get().plugins ?? {})) {
                if (source.enabled !== false)
                    await this.startConfigured(pluginId);
                this.notify(pluginId);
            }
        }).catch((error) => this.logger.error({ err: error }, "Failed to enable plugins"));
    }
    async startConfigured(pluginId) {
        const source = this.configStore.get().plugins?.[pluginId];
        if (!source || source.enabled === false || !this.canPublish(pluginId))
            return;
        this.errors.delete(pluginId);
        try {
            await this.runtime.startPlugin(pluginId, source.path, () => this.canPublish(pluginId));
        }
        catch (error) {
            if (this.canPublish(pluginId))
                this.recordFailure(pluginId, error);
        }
    }
    async startExplicit(pluginId, sourcePath) {
        try {
            await this.runtime.startPlugin(pluginId, sourcePath, () => this.canPublish(pluginId));
        }
        catch (error) {
            if (this.canPublish(pluginId)) {
                this.recordFailure(pluginId, error);
                this.notify(pluginId);
            }
            throw error;
        }
    }
    canPublish(pluginId) {
        const config = this.configStore.get();
        return (!this.globalStartsBlocked &&
            config.pluginsEnabled === true &&
            config.plugins?.[pluginId]?.enabled !== false &&
            config.plugins?.[pluginId] !== undefined);
    }
    enqueue(operation) {
        const result = this.lifecycle.then(operation, operation);
        this.lifecycle = result.then(() => undefined, () => undefined);
        return result;
    }
    recordFailure(pluginId, error) {
        this.errors.set(pluginId, error instanceof Error ? error.message : String(error));
    }
    requireSource(pluginId) {
        PluginIdSchema.parse(pluginId);
        const source = this.configStore.get().plugins?.[pluginId];
        if (!source)
            throw new Error(`Plugin is not configured: ${pluginId}`);
        return source;
    }
    requireEnabledSource(pluginId) {
        const source = this.requireSource(pluginId);
        if (source.enabled === false)
            throw new Error(`Plugin is disabled: ${pluginId}`);
        return source;
    }
    patchSource(pluginId, source) {
        this.configStore.patch({
            plugins: { ...this.configStore.get().plugins, [pluginId]: source },
        });
    }
    requireItem(pluginId) {
        const item = this.listPlugins().find((plugin) => plugin.id === pluginId);
        if (!item)
            throw new Error(`Plugin is not configured: ${pluginId}`);
        return item;
    }
    notify(pluginId) {
        for (const listener of this.listeners)
            listener(pluginId);
    }
}
//# sourceMappingURL=index.js.map