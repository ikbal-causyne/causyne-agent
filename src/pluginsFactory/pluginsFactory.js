/**
 * PluginsFactory — Autonomous Custom Integration Engine for Causyne Agent.
 *
 * Engineered in strict TypeScript.
 *
 * Responsibilities:
 * 1. Evaluate missing integration needs and assess the most token-lean and cost-effective route:
 *    - Route 1 (Native HTTP/CLI): Lowest token consumption and immediate on-demand execution.
 *    - Route 2 (Python Bridge): On-demand subprocess buffer for Python-only libraries.
 *    - Route 3 (MCP Server): Standard protocol for MCP-only services or when requested by user.
 * 2. Enforce token transparency: Disclose MCP token footprint overhead honestly, while completely
 *    honoring user preferences when MCP is chosen.
 * 3. Scaffold production-grade plugins and servers in ~/.causyne/ (never shipped inside the npm package).
 * 4. Maintain security invariants: Plugins are created disabled; MCP servers are created ungranted;
 *    SHA-256 integrity digests are calculated and recorded.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { realpathNative } from '../agent/workspaceBoundary.js';
import { causyneHome } from '../utils/paths.js';
import { assessRoute } from './strategy.js';
import { generateCliPluginScaffold, generateHttpPluginScaffold, generateMcpServerScaffold, generatePythonBridgeScaffold, shellQuote } from './templates.js';
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_ENTRY_BYTES = 512 * 1024;
const MAX_PLUGIN_BYTES = 2 * 1024 * 1024;
const MAX_PLUGIN_FILES = 128;
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_TOOLS = 32;
const CAPABILITIES = new Set(['workspace:read', 'workspace:write', 'network', 'subprocess']);
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']);
/**
 * Resolves symlinked ancestors even when the final path does not exist yet.
 * Keeps containment checks consistent on macOS, where /var is a symlink.
 */
function resolveWithExistingAncestors(target) {
    let current = path.resolve(target);
    const missing = [];
    while (!fs.existsSync(current)) {
        const parent = path.dirname(current);
        if (parent === current)
            return path.resolve(target);
        missing.unshift(path.basename(current));
        current = parent;
    }
    return path.join(realpathNative(current), ...missing);
}
/**
 * Computes the exact SHA-256 directory digest matching Causyne's pluginManager.
 */
export function computePluginDirectoryDigest(directory) {
    const files = [];
    const visit = (current) => {
        const entries = fs.readdirSync(current, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const absolute = path.join(current, entry.name);
            const stat = fs.lstatSync(absolute);
            if (stat.isSymbolicLink()) {
                throw new Error(`Plugin file must not be a symlink: ${entry.name}`);
            }
            if (stat.isDirectory()) {
                visit(absolute);
                continue;
            }
            if (stat.isFile()) {
                files.push({ absolute, relative: path.relative(directory, absolute) });
            }
        }
    };
    visit(directory);
    const digest = crypto.createHash('sha256');
    for (const file of files) {
        digest.update(file.relative);
        digest.update('\0');
        digest.update(fs.readFileSync(file.absolute));
        digest.update('\0');
    }
    return digest.digest('hex');
}
/**
 * PluginsFactory core engine.
 */
export class PluginsFactory {
    pluginsRoot;
    mcpServersRoot;
    constructor(options = {}) {
        const baseHome = causyneHome();
        this.pluginsRoot = options.pluginsDir
            ? path.resolve(options.pluginsDir)
            : path.join(baseHome, 'plugins');
        this.mcpServersRoot = options.mcpServersDir
            ? path.resolve(options.mcpServersDir)
            : path.join(baseHome, 'mcp-servers');
    }
    /**
     * Evaluates the service and generates an actionable route proposal with cost estimates.
     */
    assess(service, userPreference) {
        return assessRoute(service, userPreference);
    }
    /**
     * Scaffolds the integration into ~/.causyne/plugins or ~/.causyne/mcp-servers.
     */
    async scaffold(proposal, options = {}) {
        const service = proposal.service;
        if (typeof service.name !== 'string') {
            return {
                success: false,
                route: proposal.recommendedRoute,
                targetDirectory: '',
                createdFiles: [],
                instructions: '',
                error: 'Invalid service name. Must match ^[a-z0-9][a-z0-9-]{0,63}$'
            };
        }
        const normalizedName = service.name.trim().toLowerCase();
        if (!NAME_PATTERN.test(normalizedName)) {
            return {
                success: false,
                route: proposal.recommendedRoute,
                targetDirectory: '',
                createdFiles: [],
                instructions: '',
                error: `Invalid service name "${service.name}". Must match ^[a-z0-9][a-z0-9-]{0,63}$`
            };
        }
        const normalizedService = { ...service, name: normalizedName };
        if (typeof service.description !== 'string' || service.description.length > 2000) {
            return {
                success: false,
                route: proposal.recommendedRoute,
                targetDirectory: '',
                createdFiles: [],
                instructions: '',
                error: 'Service description must be a string of at most 2000 characters.'
            };
        }
        const route = proposal.userConfirmedRoute ?? proposal.recommendedRoute;
        if (route !== 'native_plugin' && route !== 'python_bridge' && route !== 'mcp_server') {
            return {
                success: false,
                route,
                targetDirectory: '',
                createdFiles: [],
                instructions: '',
                error: `Unsupported route "${String(route)}".`
            };
        }
        const isMcp = route === 'mcp_server';
        if (!Array.isArray(service.tools)) {
            return {
                success: false,
                route,
                targetDirectory: '',
                createdFiles: [],
                instructions: '',
                error: 'Service tools must be an array.'
            };
        }
        const toolError = this.validateTools(service.tools);
        if (toolError) {
            return {
                success: false,
                route,
                targetDirectory: '',
                createdFiles: [],
                instructions: '',
                error: toolError
            };
        }
        const capabilityError = this.validateCapabilities(service.capabilities);
        if (capabilityError) {
            return {
                success: false,
                route,
                targetDirectory: '',
                createdFiles: [],
                instructions: '',
                error: capabilityError
            };
        }
        const endpointError = this.validateEndpoint(service, route);
        if (endpointError) {
            return {
                success: false,
                route,
                targetDirectory: '',
                createdFiles: [],
                instructions: '',
                error: endpointError
            };
        }
        const baseDir = options.baseDir
            ? path.resolve(options.baseDir)
            : isMcp
                ? this.mcpServersRoot
                : this.pluginsRoot;
        const targetDir = path.join(baseDir, normalizedName);
        // Path containment check: resolve the nearest real parent so a symlinked
        // target or parent cannot redirect writes outside the base directory.
        const resolvedBase = resolveWithExistingAncestors(baseDir);
        const targetParent = path.dirname(targetDir);
        const resolvedParent = resolveWithExistingAncestors(targetParent);
        const resolvedTarget = path.join(resolvedParent, path.basename(targetDir));
        const relativeTarget = path.relative(resolvedBase, resolvedTarget);
        if (!relativeTarget || relativeTarget.startsWith('..') || path.isAbsolute(relativeTarget)) {
            return {
                success: false,
                route,
                targetDirectory: targetDir,
                createdFiles: [],
                instructions: '',
                error: `Target path escapes directory boundary: ${targetDir}`
            };
        }
        const safeLstat = (p) => {
            try {
                return fs.lstatSync(p);
            }
            catch (err) {
                if (err && err.code === 'ENOENT')
                    return null;
                throw err;
            }
        };
        const existingTargetStat = safeLstat(targetDir);
        if (existingTargetStat) {
            if (existingTargetStat.isSymbolicLink()) {
                return {
                    success: false,
                    route,
                    targetDirectory: targetDir,
                    createdFiles: [],
                    instructions: '',
                    error: `Target path must not be a symlink: ${targetDir}`
                };
            }
            if (!existingTargetStat.isDirectory()) {
                return {
                    success: false,
                    route,
                    targetDirectory: targetDir,
                    createdFiles: [],
                    instructions: '',
                    error: `Target path is not a directory: ${targetDir}`
                };
            }
            if (!options.force) {
                return {
                    success: false,
                    route,
                    targetDirectory: targetDir,
                    createdFiles: [],
                    instructions: '',
                    error: `Directory already exists: ${targetDir}. Use force: true to overwrite.`
                };
            }
        }
        // Select scaffolding payload generator based on route
        let payload;
        if (route === 'native_plugin') {
            if (service.serviceKind === 'cli' || service.cliBinary) {
                payload = generateCliPluginScaffold(normalizedService);
            }
            else {
                payload = generateHttpPluginScaffold(normalizedService);
            }
        }
        else if (route === 'python_bridge') {
            payload = generatePythonBridgeScaffold(normalizedService);
        }
        else {
            payload = generateMcpServerScaffold(normalizedService);
        }
        if (!isMcp) {
            const payloadError = this.validatePayload(payload.files);
            if (payloadError) {
                return {
                    success: false,
                    route,
                    targetDirectory: targetDir,
                    createdFiles: [],
                    instructions: '',
                    error: payloadError
                };
            }
        }
        if (options.dryRun) {
            return {
                success: true,
                route,
                targetDirectory: targetDir,
                createdFiles: payload.files.map(f => f.relativePath),
                instructions: `[Dry Run] Scaffolding plan ready for ${normalizedName} at ${targetDir}`
            };
        }
        // Write files to target directory
        const createdRoot = !fs.existsSync(targetDir);
        const createdFiles = [];
        try {
            fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
            for (const file of payload.files) {
                const filePath = path.join(targetDir, file.relativePath);
                const fileDir = path.dirname(filePath);
                const dirStat = safeLstat(fileDir);
                if (dirStat?.isSymbolicLink()) {
                    throw new Error(`Refusing to write through symlinked directory: ${fileDir}`);
                }
                const fileStat = safeLstat(filePath);
                if (fileStat) {
                    if (fileStat.isSymbolicLink()) {
                        throw new Error(`Refusing to overwrite symlinked file: ${filePath}`);
                    }
                    if (!fileStat.isFile()) {
                        throw new Error(`Refusing to overwrite non-file path: ${filePath}`);
                    }
                }
                if (!fs.existsSync(fileDir)) {
                    fs.mkdirSync(fileDir, { recursive: true, mode: 0o700 });
                }
                fs.writeFileSync(filePath, file.content, { encoding: 'utf8', mode: 0o600 });
                createdFiles.push(file.relativePath);
            }
        }
        catch (err) {
            if (createdRoot) {
                try {
                    fs.rmSync(targetDir, { recursive: true, force: true });
                }
                catch {
                    // Preserve the original write failure.
                }
            }
            return {
                success: false,
                route,
                targetDirectory: targetDir,
                createdFiles: [],
                instructions: '',
                error: `Failed to scaffold ${normalizedName}: ${err instanceof Error ? err.message : String(err)}`
            };
        }
        let digest;
        let instructions;
        if (!isMcp) {
            try {
                digest = computePluginDirectoryDigest(targetDir);
                this.recordPluginState(normalizedName, digest, baseDir);
            }
            catch (err) {
                if (createdRoot) {
                    try {
                        fs.rmSync(targetDir, { recursive: true, force: true });
                    }
                    catch {
                        // Preserve the original digest failure.
                    }
                }
                return {
                    success: false,
                    route,
                    targetDirectory: targetDir,
                    createdFiles: [],
                    instructions: '',
                    error: `Failed to finalize ${normalizedName}: ${err instanceof Error ? err.message : String(err)}`
                };
            }
            instructions = [
                `Custom plugin '${normalizedName}' successfully scaffolded at: ${targetDir}`,
                `Kind: ${route === 'python_bridge' ? 'Python Bridge Plugin' : 'Native Plugin'}`,
                `Digest (SHA-256): ${digest}`,
                `Security Status: DISABLED (Review source files before enabling)`,
                '',
                `To activate after review:`,
                `  /plugins enable ${normalizedName}`
            ].join('\n');
        }
        else {
            instructions = [
                `MCP Server '${normalizedName}' successfully scaffolded at: ${targetDir}`,
                `Kind: Model Context Protocol stdio server`,
                `Security Status: UNGRANTED (Review source files before granting)`,
                '',
                `To register and grant:`,
                `  causyne mcp add ${normalizedName} node ${shellQuote(path.join(targetDir, 'server.js'))}`,
                `  causyne mcp grant ${normalizedName}`,
                `  (or in chat: /mcp grant ${normalizedName})`
            ].join('\n');
        }
        const result = {
            success: true,
            route,
            targetDirectory: targetDir,
            createdFiles,
            instructions
        };
        if (digest !== undefined) {
            result.digest = digest;
        }
        return result;
    }
    validatePayload(files) {
        if (files.length > MAX_PLUGIN_FILES) {
            return `Plugin exceeds ${MAX_PLUGIN_FILES} files.`;
        }
        let totalBytes = 0;
        for (const file of files) {
            const bytes = Buffer.byteLength(file.content, 'utf8');
            if (file.relativePath === 'plugin.json' && bytes > MAX_MANIFEST_BYTES) {
                return `plugin.json exceeds ${MAX_MANIFEST_BYTES} bytes. Shorten descriptions or parameter schemas.`;
            }
            if (file.relativePath === 'index.js' && bytes > MAX_ENTRY_BYTES) {
                return `index.js exceeds ${MAX_ENTRY_BYTES} bytes. Shorten descriptions or parameter schemas.`;
            }
            totalBytes += bytes;
        }
        if (totalBytes > MAX_PLUGIN_BYTES) {
            return `Plugin exceeds ${MAX_PLUGIN_BYTES} bytes in total.`;
        }
        return null;
    }
    /**
     * Rejects descriptors that the plugin loader would refuse after the factory
     * has already written files and recorded a digest.
     */
    validateTools(tools) {
        if (tools.length > MAX_TOOLS) {
            return `Plugin exceeds ${MAX_TOOLS} tools.`;
        }
        const seen = new Set();
        for (let index = 0; index < tools.length; index += 1) {
            const tool = tools[index];
            if (!tool || typeof tool !== 'object' || Array.isArray(tool)) {
                return `Tool at index ${index} must be an object.`;
            }
            if (!TOOL_NAME_PATTERN.test(tool.name)) {
                return `Invalid tool name "${tool.name}". Must match ^[a-z][a-z0-9_-]{0,63}$`;
            }
            if (seen.has(tool.name)) {
                return `Duplicate tool name "${tool.name}".`;
            }
            seen.add(tool.name);
            if (typeof tool.description !== 'string' || !tool.description.trim()) {
                return `Tool "${tool.name}" requires a non-empty description.`;
            }
            if (!tool.parameters || tool.parameters.type !== 'object') {
                return `Tool "${tool.name}" parameters must be an object JSON schema.`;
            }
            if (tool.parameters.properties !== undefined &&
                (tool.parameters.properties === null || typeof tool.parameters.properties !== 'object' || Array.isArray(tool.parameters.properties))) {
                return `Tool "${tool.name}" parameters.properties must be an object.`;
            }
            if (tool.parameters.required !== undefined &&
                (!Array.isArray(tool.parameters.required) || tool.parameters.required.some(item => typeof item !== 'string'))) {
                return `Tool "${tool.name}" parameters.required must be an array of strings.`;
            }
            if (tool.httpMethod !== undefined && !HTTP_METHODS.has(tool.httpMethod)) {
                return `Tool "${tool.name}" has invalid httpMethod "${String(tool.httpMethod)}".`;
            }
            for (const field of ['httpPath', 'cliSubcommand', 'pythonMethod']) {
                const value = tool[field];
                if (value !== undefined && typeof value !== 'string') {
                    return `Tool "${tool.name}" field "${field}" must be a string.`;
                }
            }
            if (tool.httpPath !== undefined) {
                const httpPath = tool.httpPath;
                if (httpPath.startsWith('//') ||
                    httpPath.includes('#') ||
                    httpPath.includes('\\') ||
                    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(httpPath)) {
                    return `Tool "${tool.name}" httpPath must be a relative path, received "${httpPath}".`;
                }
            }
        }
        return null;
    }
    validateCapabilities(capabilities) {
        if (capabilities === undefined || capabilities === null)
            return null;
        if (!Array.isArray(capabilities))
            return 'Capabilities must be an array.';
        for (const capability of capabilities) {
            if (!CAPABILITIES.has(capability)) {
                return `Unknown capability "${capability}".`;
            }
        }
        return null;
    }
    validateEndpoint(service, route) {
        const isHttpNative = route === 'native_plugin' && service.serviceKind !== 'cli' && !service.cliBinary;
        if (!isHttpNative || !service.endpoint)
            return null;
        let parsed;
        try {
            parsed = new URL(service.endpoint);
        }
        catch {
            return `Invalid endpoint URL "${service.endpoint}".`;
        }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return `Endpoint must use http or https, received "${parsed.protocol}".`;
        }
        if (parsed.username || parsed.password) {
            return 'Endpoint must not embed credentials. Use authEnvVar instead.';
        }
        if (parsed.search || parsed.hash) {
            return 'Endpoint must not include query strings or fragments. Put query parameters in httpPath.';
        }
        return null;
    }
    /**
     * Ensures state.json records the newly scaffolded plugin as disabled.
     */
    recordPluginState(pluginName, digest, stateRoot = this.pluginsRoot) {
        try {
            if (!fs.existsSync(stateRoot)) {
                fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
            }
            const stateFile = path.join(stateRoot, 'state.json');
            let state = {
                version: 1,
                plugins: {}
            };
            if (fs.existsSync(stateFile)) {
                try {
                    const raw = fs.readFileSync(stateFile, 'utf8');
                    const parsed = JSON.parse(raw);
                    const parsedPlugins = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                        ? parsed.plugins
                        : undefined;
                    if (parsedPlugins && typeof parsedPlugins === 'object' && !Array.isArray(parsedPlugins)) {
                        state = { version: 1, plugins: parsedPlugins };
                    }
                }
                catch {
                    // ignore corrupted state
                }
            }
            state.plugins[pluginName] = {
                enabled: false,
                digest
            };
            const tmp = `${stateFile}.tmp_${process.pid}_${Date.now()}`;
            fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
            fs.renameSync(tmp, stateFile);
        }
        catch {
            // Graceful fallback if plugins directory is mock or read-only
        }
    }
}
/**
 * Top-level convenience function for evaluating route.
 */
export function assessPluginRoute(service, userPreference) {
    const factory = new PluginsFactory();
    return factory.assess(service, userPreference);
}
/**
 * Top-level convenience function for scaffolding.
 */
export async function scaffoldPlugin(proposal, options) {
    const factory = new PluginsFactory();
    return factory.scaffold(proposal, options);
}
