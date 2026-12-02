const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ARRAY_INDEX = 2000;
export const MAX_SURFACE_DEPTH = 24;
function decodePointerToken(token) {
    return token.replace(/~1/g, '/').replace(/~0/g, '~');
}
function parsePointerSegments(pointer) {
    if (typeof pointer !== 'string')
        return null;
    const trimmed = pointer.trim();
    if (!trimmed || trimmed === '/')
        return [];
    const raw = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
    const parts = raw.split('/').map(decodePointerToken);
    for (const part of parts) {
        if (FORBIDDEN_KEYS.has(part))
            return null;
    }
    return parts;
}
function safeCloneData(value, depth = 0) {
    if (depth > 16 || value === null || typeof value !== 'object')
        return value;
    if (Array.isArray(value)) {
        return value.slice(0, MAX_ARRAY_INDEX).map((item) => safeCloneData(item, depth + 1));
    }
    const out = Object.create(null);
    for (const [key, val] of Object.entries(value)) {
        if (FORBIDDEN_KEYS.has(key))
            continue;
        Object.defineProperty(out, key, {
            value: safeCloneData(val, depth + 1),
            enumerable: true,
            writable: true,
            configurable: true
        });
    }
    return out;
}
export function isPointerBinding(value) {
    return typeof value === 'object'
        && value !== null
        && '$path' in value
        && typeof value.$path === 'string';
}
export class UiSurfaceStore {
    surfaceId;
    rootId;
    components = new Map();
    dataModel = Object.create(null);
    listeners = new Set();
    constructor(spec) {
        this.surfaceId = spec.surfaceId;
        this.rootId = spec.rootId || 'root';
        if (spec.dataModel && typeof spec.dataModel === 'object') {
            this.dataModel = safeCloneData(spec.dataModel);
        }
        this.upsertComponents(spec.components);
    }
    getComponent(id) {
        return this.components.get(id);
    }
    upsertComponents(nodes) {
        if (!Array.isArray(nodes))
            return;
        for (const node of nodes) {
            if (!node || typeof node !== 'object' || typeof node.id !== 'string' || !node.id.trim())
                continue;
            this.components.set(node.id, node);
        }
        this.notify();
    }
    replaceSpec(spec) {
        this.rootId = spec.rootId || 'root';
        this.components.clear();
        if (spec.dataModel && typeof spec.dataModel === 'object') {
            this.dataModel = safeCloneData(spec.dataModel);
        }
        else {
            this.dataModel = Object.create(null);
        }
        this.upsertComponents(spec.components);
    }
    updateDataModel(pointerPath, value) {
        if (!pointerPath || pointerPath === '/') {
            if (value && typeof value === 'object' && !Array.isArray(value)) {
                this.dataModel = safeCloneData(value);
                this.notify();
            }
            return;
        }
        const segments = parsePointerSegments(pointerPath);
        if (!segments || segments.length === 0)
            return;
        let cursor = this.dataModel;
        for (let i = 0; i < segments.length - 1; i++) {
            const seg = segments[i];
            if (Array.isArray(cursor)) {
                const idx = Number(seg);
                if (!Number.isInteger(idx) || idx < 0 || idx >= MAX_ARRAY_INDEX)
                    return;
                if (!cursor[idx] || typeof cursor[idx] !== 'object') {
                    cursor[idx] = Object.create(null);
                }
                cursor = cursor[idx];
            }
            else if (cursor && typeof cursor === 'object') {
                const rec = cursor;
                if (!Object.prototype.hasOwnProperty.call(rec, seg) || !rec[seg] || typeof rec[seg] !== 'object') {
                    Object.defineProperty(rec, seg, {
                        value: Object.create(null),
                        enumerable: true,
                        writable: true,
                        configurable: true
                    });
                }
                cursor = rec[seg];
            }
            else {
                return;
            }
        }
        const leaf = segments[segments.length - 1];
        if (Array.isArray(cursor)) {
            const idx = Number(leaf);
            if (!Number.isInteger(idx) || idx < 0 || idx >= MAX_ARRAY_INDEX)
                return;
            if (value === null)
                cursor.splice(idx, 1);
            else
                cursor[idx] = safeCloneData(value);
        }
        else if (cursor && typeof cursor === 'object') {
            const rec = cursor;
            if (value === null) {
                delete rec[leaf];
            }
            else {
                Object.defineProperty(rec, leaf, {
                    value: safeCloneData(value),
                    enumerable: true,
                    writable: true,
                    configurable: true
                });
            }
        }
        this.notify();
    }
    resolvePointer(pointer, scopePrefix = '') {
        if (typeof pointer !== 'string')
            return undefined;
        const fullPointer = pointer.startsWith('/')
            ? pointer
            : (scopePrefix ? `${scopePrefix.replace(/\/$/, '')}/${pointer}` : `/${pointer}`);
        const segments = parsePointerSegments(fullPointer);
        if (!segments)
            return undefined;
        let cursor = this.dataModel;
        for (const seg of segments) {
            if (cursor === null || typeof cursor !== 'object')
                return undefined;
            if (Array.isArray(cursor)) {
                const idx = Number(seg);
                if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length)
                    return undefined;
                cursor = cursor[idx];
            }
            else {
                const rec = cursor;
                if (!Object.prototype.hasOwnProperty.call(rec, seg))
                    return undefined;
                cursor = rec[seg];
            }
        }
        return cursor;
    }
    resolveValue(bound, fallback, scopePrefix = '') {
        if (bound === undefined)
            return fallback;
        if (isPointerBinding(bound)) {
            const resolved = this.resolvePointer(bound.$path, scopePrefix);
            return resolved !== undefined && resolved !== null ? resolved : fallback;
        }
        return bound;
    }
    subscribe(listener) {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }
    notify() {
        for (const listener of [...this.listeners]) {
            try {
                listener();
            }
            catch {
                // Isolate subscriber errors so one bad listener does not halt surface updates.
            }
        }
    }
}
