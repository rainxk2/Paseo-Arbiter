import { fork } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { compilePlugin } from "./compiler.js";
import { readPluginManifest } from "./manifest.js";
import { PluginSessionSocket } from "./session-socket.js";
const ENTRY_FILENAME = "index.ts";
// COMPAT(plugin-index-tsx): added in v0.4, remove after 2027-02-17
const LEGACY_ENTRY_FILENAME = "index.tsx";
const REQUEST_TIMEOUT_MS = 30000;
const MAX_LOG_ENTRIES = 500;
const MAX_LOG_BYTES = 256 * 1024;
const MAX_LOG_LINE_BYTES = 16 * 1024;
class PluginOutputCapture {
    constructor(child, emit) {
        this.emit = emit;
        this.pending = new Map([
            ["stdout", Buffer.alloc(0)],
            ["stderr", Buffer.alloc(0)],
        ]);
        this.overflowed = new Set();
        this.lastActivity = new Map();
        this.activitySequence = 0;
        this.flushed = false;
        child.stdout?.on("data", (chunk) => this.write("stdout", chunk));
        child.stderr?.on("data", (chunk) => this.write("stderr", chunk));
        child.on("close", () => this.flush());
    }
    write(stream, chunk) {
        if (this.flushed)
            return;
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        let offset = 0;
        while (offset < data.length) {
            const newline = data.indexOf(0x0a, offset);
            const end = newline === -1 ? data.length : newline;
            this.append(stream, data.subarray(offset, end));
            if (newline === -1)
                return;
            this.emitLine(stream);
            offset = newline + 1;
        }
    }
    append(stream, chunk) {
        if (chunk.length > 0)
            this.lastActivity.set(stream, ++this.activitySequence);
        const current = this.pending.get(stream) ?? Buffer.alloc(0);
        const remaining = MAX_LOG_LINE_BYTES - current.length;
        if (chunk.length > remaining)
            this.overflowed.add(stream);
        if (remaining <= 0)
            return;
        this.pending.set(stream, Buffer.concat([current, chunk.subarray(0, remaining)]));
    }
    emitLine(stream) {
        let line = this.pending.get(stream) ?? Buffer.alloc(0);
        if (!this.overflowed.has(stream) && line.at(-1) === 0x0d)
            line = line.subarray(0, -1);
        this.emit(stream, line.toString("utf8"));
        this.pending.set(stream, Buffer.alloc(0));
        this.overflowed.delete(stream);
        this.lastActivity.delete(stream);
    }
    flush() {
        if (this.flushed)
            return;
        this.flushed = true;
        const pendingStreams = ["stdout", "stderr"]
            .filter((stream) => (this.pending.get(stream)?.length ?? 0) > 0 || this.overflowed.has(stream))
            .sort((left, right) => (this.lastActivity.get(left) ?? 0) - (this.lastActivity.get(right) ?? 0));
        for (const stream of pendingStreams) {
            this.emitLine(stream);
        }
    }
}
function resolveWorkerUrl() {
    return new URL(import.meta.url.endsWith(".ts") ? "./plugin-process.ts" : "./plugin-process.js", import.meta.url);
}
function resolveWorkerExecArgv() {
    if (!import.meta.url.endsWith(".ts"))
        return [];
    const loaderUrl = new URL("../../terminal/terminal-ts-loader.mjs", import.meta.url).href;
    const importSource = [
        'import { register } from "node:module";',
        'import { pathToFileURL } from "node:url";',
        `register(${JSON.stringify(loaderUrl)}, pathToFileURL("./"));`,
    ].join(" ");
    return [
        "--experimental-strip-types",
        "--import",
        `data:text/javascript,${encodeURIComponent(importSource)}`,
    ];
}
function spawnPluginChild() {
    return fork(fileURLToPath(resolveWorkerUrl()), [], {
        execArgv: resolveWorkerExecArgv(),
        serialization: "advanced",
        stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
}
function terminatePluginChild(child) {
    if (child.connected)
        child.disconnect();
    if (!child.killed)
        child.kill();
}
function describeError(error) {
    return error instanceof Error ? error.message : String(error);
}
function send(child, message) {
    return new Promise((resolve, reject) => {
        child.send(message, (error) => {
            if (error) {
                reject(error);
                return;
            }
            resolve();
        });
    });
}
async function resolveEntryPath(directory) {
    for (const filename of [ENTRY_FILENAME, LEGACY_ENTRY_FILENAME]) {
        const filePath = path.join(directory, filename);
        const info = await stat(filePath).catch(() => null);
        if (info?.isFile())
            return filePath;
    }
    throw new Error(`Plugin entry point is missing: ${path.join(directory, ENTRY_FILENAME)}`);
}
export class PluginRuntime {
    constructor(logger, dependencies = {}) {
        this.plugins = new Map();
        this.logTails = new Map();
        this.listeners = new Set();
        this.logger = logger.child({ module: "plugins" });
        this.spawnChild = dependencies.spawnChild ?? spawnPluginChild;
        this.sessionHost = dependencies.sessionHost ?? null;
    }
    bindPaseoSessionHost(sessionHost) {
        if (this.plugins.size > 0)
            throw new Error("Cannot replace the plugin session host while running");
        this.sessionHost = sessionHost;
    }
    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    async startPlugin(pluginId, configuredPath, canPublish = () => true) {
        if (this.plugins.has(pluginId))
            throw new Error(`Plugin is already running: ${pluginId}`);
        this.appendLog(pluginId, "stdout", "[paseo] Loading plugin");
        const loaded = await this.loadDirectoryPlugin(pluginId, configuredPath).catch((error) => {
            this.appendLog(pluginId, "stderr", `[paseo] Plugin failed to load: ${describeError(error)}`);
            throw error;
        });
        if (!canPublish()) {
            await this.stopPlugin(loaded);
            throw new Error(`Plugin start cancelled: ${pluginId}`);
        }
        this.plugins.set(pluginId, loaded);
        this.appendLog(pluginId, "stdout", "[paseo] Plugin ready");
    }
    async stopPluginById(pluginId) {
        const loaded = this.plugins.get(pluginId);
        if (!loaded)
            return false;
        this.plugins.delete(pluginId);
        this.rejectPending(loaded, `Plugin stopped: ${pluginId}`);
        await this.stopPlugin(loaded);
        return true;
    }
    catalog() {
        return [...this.plugins.values()]
            .map(({ id, clientBundle }) => ({ id, clientBundle }))
            .sort((left, right) => left.id.localeCompare(right.id));
    }
    getLogs(pluginId) {
        return (this.logTails.get(pluginId)?.entries.map((entry) => ({
            sequence: entry.sequence,
            timestamp: entry.timestamp,
            stream: entry.stream,
            message: entry.message,
        })) ?? []);
    }
    clearLogs(pluginId) {
        this.logTails.delete(pluginId);
    }
    async invoke(pluginId, method, input) {
        const loaded = this.plugins.get(pluginId);
        if (!loaded)
            throw new Error(`Plugin is not available: ${pluginId}`);
        if (!loaded.methods.has(method))
            throw new Error(`Plugin ${pluginId} does not contribute RPC ${method}`);
        const requestId = randomUUID();
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                loaded.pending.delete(requestId);
                reject(new Error(`Plugin RPC timed out: ${pluginId}.${method}`));
            }, REQUEST_TIMEOUT_MS);
            loaded.pending.set(requestId, { resolve, reject, timeout });
            void send(loaded.child, { type: "invoke", requestId, method, input }).catch((error) => {
                clearTimeout(timeout);
                loaded.pending.delete(requestId);
                reject(error);
            });
        });
    }
    async stopAll() {
        const loaded = [...this.plugins.values()];
        this.plugins.clear();
        for (const plugin of loaded) {
            this.rejectPending(plugin, `Plugin stopped: ${plugin.id}`);
        }
        await Promise.all(loaded.map((plugin) => this.stopPlugin(plugin)));
    }
    async loadDirectoryPlugin(pluginId, configuredPath) {
        const directory = path.resolve(configuredPath);
        await readPluginManifest(directory);
        const entryPath = await resolveEntryPath(directory);
        const bundles = await compilePlugin(entryPath);
        const sessionHost = this.sessionHost;
        if (!sessionHost)
            throw new Error("Plugin Paseo session host is not attached");
        const child = this.spawnChild();
        const outputCapture = new PluginOutputCapture(child, (stream, message) => {
            this.appendLog(pluginId, stream, message);
        });
        const sessionSocket = new PluginSessionSocket(child);
        const pending = new Map();
        const sessionAttachment = await sessionHost
            .attachPluginSocket(pluginId, sessionSocket)
            .catch((error) => {
            terminatePluginChild(child);
            throw error;
        });
        let loaded = null;
        let methods;
        try {
            methods = await new Promise((resolve, reject) => {
                let settled = false;
                const timeout = setTimeout(() => fail(new Error(`Plugin ${pluginId} did not initialize`)), REQUEST_TIMEOUT_MS);
                const fail = (error) => {
                    if (settled)
                        return;
                    settled = true;
                    clearTimeout(timeout);
                    reject(error);
                };
                child.on("message", (message) => {
                    if (message.type === "paseo_frame") {
                        sessionSocket.receive(message.data, message.isBinary);
                    }
                    else if (message.type === "paseo_close") {
                        sessionSocket.peerClosed();
                    }
                    else if (message.type === "ready") {
                        if (settled)
                            return;
                        settled = true;
                        clearTimeout(timeout);
                        resolve(message.methods);
                    }
                    else if (message.type === "fatal") {
                        fail(new Error(message.error));
                    }
                    else if (loaded) {
                        this.handleChildMessage(loaded, message);
                    }
                });
                child.on("close", () => {
                    sessionSocket.peerClosed();
                    if (!loaded) {
                        fail(new Error(`Plugin ${pluginId} exited during initialization`));
                        return;
                    }
                    void this.handleChildClose(loaded);
                });
                void send(child, {
                    type: "initialize",
                    pluginId,
                    bundle: bundles.serverBundle,
                }).catch(fail);
            });
        }
        catch (error) {
            sessionSocket.close();
            await sessionAttachment.closed;
            terminatePluginChild(child);
            throw error;
        }
        loaded = {
            id: pluginId,
            clientBundle: bundles.clientBundle,
            methods: new Set(methods),
            child,
            outputCapture,
            pending,
            sessionSocket,
            sessionClosed: sessionAttachment.closed,
        };
        this.logger.info({ pluginId, methods }, "Loaded plugin");
        return loaded;
    }
    handleChildMessage(loaded, message) {
        if (message.type !== "result" && message.type !== "error")
            return;
        const pending = loaded.pending.get(message.requestId);
        if (!pending)
            return;
        loaded.pending.delete(message.requestId);
        clearTimeout(pending.timeout);
        if (message.type === "result")
            pending.resolve(message.output);
        else
            pending.reject(new Error(message.error));
    }
    async handleChildClose(loaded) {
        loaded.sessionSocket.peerClosed();
        const wasPublished = this.plugins.get(loaded.id) === loaded;
        if (wasPublished) {
            this.plugins.delete(loaded.id);
        }
        this.rejectPending(loaded, `Plugin process exited: ${loaded.id}`);
        await loaded.sessionClosed;
        if (wasPublished)
            this.notify(loaded.id, `Plugin process exited: ${loaded.id}`);
    }
    async stopPlugin(loaded) {
        this.appendLog(loaded.id, "stdout", "[paseo] Stopping plugin");
        if (loaded.child.killed) {
            loaded.sessionSocket.peerClosed();
            await loaded.sessionClosed;
            this.appendLog(loaded.id, "stdout", "[paseo] Plugin stopped");
            return;
        }
        const closed = new Promise((resolve) => loaded.child.on("close", () => {
            resolve();
        }));
        if (loaded.child.connected) {
            await send(loaded.child, { type: "shutdown" }).catch(() => undefined);
        }
        await closed;
        loaded.sessionSocket.peerClosed();
        await loaded.sessionClosed;
        this.appendLog(loaded.id, "stdout", "[paseo] Plugin stopped");
    }
    rejectPending(loaded, message) {
        for (const invocation of loaded.pending.values()) {
            clearTimeout(invocation.timeout);
            invocation.reject(new Error(message));
        }
        loaded.pending.clear();
    }
    appendLog(pluginId, stream, message) {
        const boundedMessage = Buffer.from(message).subarray(0, MAX_LOG_LINE_BYTES).toString("utf8");
        let tail = this.logTails.get(pluginId);
        if (!tail) {
            tail = { entries: [], bytes: 0, nextSequence: 1 };
            this.logTails.set(pluginId, tail);
        }
        const entry = {
            sequence: tail.nextSequence++,
            timestamp: new Date().toISOString(),
            stream,
            message: boundedMessage,
        };
        tail.entries.push(entry);
        tail.bytes += Buffer.byteLength(boundedMessage);
        while (tail.entries.length > MAX_LOG_ENTRIES || tail.bytes > MAX_LOG_BYTES) {
            const removed = tail.entries.shift();
            if (!removed)
                break;
            tail.bytes -= Buffer.byteLength(removed.message);
        }
        this.logger.info({ pluginId, ...entry }, "Plugin output");
    }
    notify(pluginId, error) {
        for (const listener of this.listeners)
            listener(pluginId, error);
    }
}
//# sourceMappingURL=runtime.js.map