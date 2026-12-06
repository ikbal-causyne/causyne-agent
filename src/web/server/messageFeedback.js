import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '../../infra/atomicWriter.js';
import { causyneHome } from '../../utils/paths.js';
import { SAFE_SESSION_ID_RE } from './security.js';
const MAX_SESSIONS = 500;
const MAX_RATINGS_PER_SESSION = 200;
const MAX_STORE_BYTES = 2 * 1024 * 1024;
function feedbackStorePath() {
    return path.join(causyneHome(), 'message-feedback.json');
}
function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function readStore() {
    const file = feedbackStorePath();
    try {
        if (!fs.existsSync(file))
            return { version: 1, sessions: {} };
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_STORE_BYTES) {
            return { version: 1, sessions: {} };
        }
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!isPlainObject(parsed) || !isPlainObject(parsed.sessions)) {
            return { version: 1, sessions: {} };
        }
        const sessions = {};
        for (const [sid, rawMap] of Object.entries(parsed.sessions)) {
            if (!SAFE_SESSION_ID_RE.test(sid) || !isPlainObject(rawMap))
                continue;
            const cleanMap = {};
            let count = 0;
            for (const [idxKey, val] of Object.entries(rawMap)) {
                if (count >= MAX_RATINGS_PER_SESSION)
                    break;
                if (!/^\d{1,5}$/.test(idxKey))
                    continue;
                if (val !== 'up' && val !== 'down')
                    continue;
                cleanMap[idxKey] = val;
                count += 1;
            }
            if (count > 0)
                sessions[sid] = cleanMap;
            if (Object.keys(sessions).length >= MAX_SESSIONS)
                break;
        }
        return { version: 1, sessions };
    }
    catch {
        return { version: 1, sessions: {} };
    }
}
function writeStore(store) {
    const file = feedbackStorePath();
    try {
        const dir = path.dirname(file);
        if (!fs.existsSync(dir))
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (fs.existsSync(file)) {
            const stat = fs.lstatSync(file);
            if (stat.isSymbolicLink() || !stat.isFile())
                return false;
        }
        const entries = Object.entries(store.sessions);
        const boundedSessions = {};
        for (const [sid, map] of entries.slice(-MAX_SESSIONS)) {
            if (Object.keys(map).length > 0)
                boundedSessions[sid] = map;
        }
        const payload = { version: 1, sessions: boundedSessions };
        atomicWriteFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
        return true;
    }
    catch {
        return false;
    }
}
function toNumericRecord(raw) {
    const out = {};
    if (!raw)
        return out;
    for (const [key, val] of Object.entries(raw)) {
        const idx = Number.parseInt(key, 10);
        if (Number.isInteger(idx) && idx >= 0 && (val === 'up' || val === 'down')) {
            out[idx] = val;
        }
    }
    return out;
}
export function getSessionFeedback(sessionId) {
    if (!SAFE_SESSION_ID_RE.test(sessionId))
        return {};
    const store = readStore();
    return toNumericRecord(store.sessions[sessionId]);
}
export function setMessageFeedback(sessionId, messageIndex, rating) {
    if (!SAFE_SESSION_ID_RE.test(sessionId))
        return {};
    if (!Number.isInteger(messageIndex) || messageIndex < 0 || messageIndex > 10000)
        return {};
    const store = readStore();
    const current = { ...(store.sessions[sessionId] ?? {}) };
    const key = String(messageIndex);
    if (rating === null) {
        delete current[key];
    }
    else {
        current[key] = rating;
        const keys = Object.keys(current);
        if (keys.length > MAX_RATINGS_PER_SESSION) {
            for (const dropKey of keys.slice(0, keys.length - MAX_RATINGS_PER_SESSION)) {
                delete current[dropKey];
            }
        }
    }
    if (Object.keys(current).length === 0) {
        delete store.sessions[sessionId];
    }
    else {
        store.sessions[sessionId] = current;
    }
    writeStore(store);
    return toNumericRecord(store.sessions[sessionId]);
}
export function deleteSessionFeedback(sessionId) {
    if (!SAFE_SESSION_ID_RE.test(sessionId))
        return;
    const store = readStore();
    if (!(sessionId in store.sessions))
        return;
    delete store.sessions[sessionId];
    writeStore(store);
}
export function pruneSessionFeedbackAfter(sessionId, maxMessageIndex) {
    if (!SAFE_SESSION_ID_RE.test(sessionId))
        return {};
    const store = readStore();
    const current = store.sessions[sessionId];
    if (!current)
        return {};
    const kept = {};
    for (const [key, val] of Object.entries(current)) {
        const idx = Number.parseInt(key, 10);
        if (Number.isInteger(idx) && idx >= 0 && idx <= maxMessageIndex && (val === 'up' || val === 'down')) {
            kept[key] = val;
        }
    }
    if (Object.keys(kept).length === 0) {
        delete store.sessions[sessionId];
    }
    else {
        store.sessions[sessionId] = kept;
    }
    writeStore(store);
    return toNumericRecord(store.sessions[sessionId]);
}
