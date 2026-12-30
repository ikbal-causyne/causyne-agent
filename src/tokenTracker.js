import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { causyneHome } from './utils/paths.js';
import { getEnterpriseGovernanceControls } from './enterprisePolicy.js';
const USAGE_DIR = path.join(causyneHome(), 'usage');
let usageQueue = Promise.resolve();
function withUsageLock(fn) {
    const run = usageQueue.then(fn, fn);
    usageQueue = run.then(() => { }, () => { });
    return run;
}
let usageTempCounter = 0;
function writeUsageFile(file, payload) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.tmp_${process.pid}_${++usageTempCounter}_${crypto.randomBytes(4).toString('hex')}`;
    try {
        const fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        try {
            fs.writeFileSync(fd, JSON.stringify(payload, null, 2), 'utf8');
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temp, file);
    }
    catch (err) {
        try {
            if (fs.existsSync(temp))
                fs.unlinkSync(temp);
        }
        catch { /* ignore */ }
        throw err;
    }
}
function localDateKey(when = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
}
const ASTRA_LONG_CONTEXT_THRESHOLD = 272000;
export class TokenTracker {
    config;
    budget;
    taskTokens;
    taskCostUsd;
    sessionTokens;
    sessionCostUsd;
    largestStepTokens;
    // Applied after every settings reload; prevents trackUsage() from silently
    // dropping the limit selected at the beginning of this run.
    enforcedTaskTokenLimit;
    constructor() {
        this.config = loadConfig();
        this.budget = this.config.tokenBudget || { enabled: false };
        this.taskTokens = 0;
        this.taskCostUsd = 0;
        this.sessionTokens = 0;
        this.sessionCostUsd = 0;
        this.largestStepTokens = 0;
        this.enforcedTaskTokenLimit = null;
        this.ensureUsageDir();
    }
    getPricing(promptTokens = 0) {
        const provider = this.config.provider?.toLowerCase() || '';
        const model = this.config.model?.toLowerCase() || '';
        // Strictly zero-cost routes: local Ollama, :free models, OpenRouter free router, ACP peers, Antigravity
        if (provider === 'ollama'
            || provider === 'openrouter-free'
            || provider === 'acp'
            || provider.startsWith('acp/')
            || provider === 'antigravity'
            || provider === 'agy'
            || model === 'openrouter/free'
            || model.endsWith(':free')) {
            return [0.00, 0.00];
        }
        if (provider === 'groq' || provider === 'cerebras') {
            return [0.00, 0.00];
        }
        if (provider === 'deepseek') {
            if (model.includes('pro'))
                return [0.435, 0.87];
            if (model.includes('reasoner'))
                return [0.55, 2.19];
            if (model.includes('flash') || model.includes('chat'))
                return [0.14, 0.28];
            return [0.14, 0.28];
        }
        if (provider === 'muse' || provider === 'meta') {
            if (model.includes('-contributor'))
                return [0.10, 0.20];
            return [1.25, 4.25];
        }
        if (provider === 'qwen' || provider === 'dashscope') {
            if (model.includes('max'))
                return [1.25, 3.75];
            if (model.includes('plus'))
                return [0.32, 1.28];
            if (model.includes('flash') || model.includes('turbo'))
                return [0.19, 1.13];
            return [0.32, 1.28];
        }
        if (provider === 'openai') {
            if (model.includes('astra')) {
                return promptTokens > ASTRA_LONG_CONTEXT_THRESHOLD ? [20.00, 75.00] : [10.00, 50.00];
            }
            if (model.includes('sol'))
                return [5.00, 30.00];
            if (model.includes('terra'))
                return [2.50, 15.00];
            if (model.includes('luna'))
                return [1.00, 1.00];
            if (model.includes('gpt-4o-mini') || model.includes('gpt-4.1-mini') || model.includes('o3-mini') || model.includes('o4-mini')) {
                return [0.75, 4.50];
            }
            if (model.includes('gpt-4o') || model.includes('gpt-4.1'))
                return [2.50, 10.00];
            if (model.includes('mini'))
                return [0.75, 4.50];
            return [5.00, 30.00];
        }
        if (provider === 'anthropic') {
            if (model.includes('fable') || model.includes('mythos'))
                return [10.00, 50.00];
            if (model.includes('opus'))
                return [5.00, 25.00];
            if (model.includes('sonnet-4-6') || model.includes('sonnet-4-5') || model.includes('3-7-sonnet') || model.includes('3-5-sonnet')) {
                return [3.00, 15.00];
            }
            if (model.includes('sonnet'))
                return [2.00, 10.00];
            if (model.includes('haiku'))
                return [1.00, 5.00];
            return [2.00, 10.00];
        }
        if (provider === 'gemini') {
            if (model.includes('pro'))
                return [2.00, 12.00];
            if (model.includes('flash-lite'))
                return [0.25, 1.50];
            if (model.includes('2.5-flash') || model.includes('2.0-flash') || model.includes('1.5-flash'))
                return [0.15, 0.60];
            if (model.includes('3.6-flash') || model.includes('3-6-flash'))
                return [1.50, 7.50];
            if (model.includes('flash'))
                return [1.50, 9.00];
            return [1.50, 9.00];
        }
        if (provider === 'mistral') {
            if (model.includes('codestral') || model.includes('devstral'))
                return [0.30, 0.90];
            if (model.includes('large'))
                return [2.00, 6.00];
            return [0.20, 0.60];
        }
        if (provider === 'xai') {
            if (model.includes('mini'))
                return [0.30, 0.50];
            return [3.00, 15.00];
        }
        if (provider === 'moonshot') {
            return [0.60, 2.50];
        }
        if (provider === 'openrouter') {
            if (model.includes('deepseek'))
                return [0.28, 0.56];
            if (model.includes('qwen') || model.includes('llama') || model.includes('mistral'))
                return [0.20, 0.60];
            if (model.includes('haiku') || model.includes('mini') || model.includes('flash'))
                return [0.50, 2.00];
            if (model.includes('sonnet'))
                return [3.00, 15.00];
            if (model.includes('opus'))
                return [5.00, 25.00];
            return [1.00, 3.00];
        }
        return [5.00, 15.00];
    }
    cachedInputMultiplier() {
        const provider = this.config.provider?.toLowerCase();
        if (provider === 'anthropic') {
            const model = this.config.model?.toLowerCase() || '';
            if (model.includes('fable-5-1'))
                return 0.025;
            return 0.1;
        }
        if (provider === 'deepseek')
            return 0.1;
        if (provider === 'muse' || provider === 'meta') {
            const model = this.config.model?.toLowerCase() || '';
            return model.includes('-contributor') ? 0.02 : 0.12;
        }
        if (provider === 'openai') {
            const model = this.config.model?.toLowerCase() || '';
            if (model.includes('astra'))
                return 0.1;
        }
        return 0.5;
    }
    calculateCost(promptTokens, completionTokens, usageDetail = null) {
        if (usageDetail && typeof usageDetail.costUsd === 'number' && Number.isFinite(usageDetail.costUsd) && usageDetail.costUsd >= 0) {
            return usageDetail.costUsd;
        }
        const safePrompt = Number.isFinite(promptTokens) ? Math.max(0, Number(promptTokens)) : 0;
        const safeCompletion = Number.isFinite(completionTokens) ? Math.max(0, Number(completionTokens)) : 0;
        const [promptPrice, completionPrice] = this.getPricing(safePrompt);
        const rawCached = Number(usageDetail?.cachedPromptTokens ?? 0);
        const cachedTokens = Math.min(Number.isFinite(rawCached) ? Math.max(0, rawCached) : 0, safePrompt);
        const rawWrite = Number(usageDetail?.cacheWriteTokens ?? 0);
        const writeTokens = Math.min(Number.isFinite(rawWrite) ? Math.max(0, rawWrite) : 0, safePrompt - cachedTokens);
        const fullPriceTokens = Math.max(0, safePrompt - cachedTokens - writeTokens);
        const rawMult = Number(usageDetail?.cacheWriteMultiplier ?? 1.25);
        const writeMultiplier = Number.isFinite(rawMult) && rawMult >= 0 ? rawMult : 1.25;
        const promptCost = (fullPriceTokens / 1_000_000) * promptPrice +
            (cachedTokens / 1_000_000) * promptPrice * this.cachedInputMultiplier() +
            (writeTokens / 1_000_000) * promptPrice * writeMultiplier;
        const completionCost = (safeCompletion / 1_000_000) * completionPrice;
        return promptCost + completionCost;
    }
    getMediaPricing(provider = '', model = '', mediaType = 'image') {
        const p = provider.toLowerCase();
        const m = model.toLowerCase();
        if (p === 'muse' || p === 'meta') {
            if (mediaType === 'video_animation')
                return 0;
            return 0.01;
        }
        if (p === 'gemini') {
            if (mediaType === 'video_animation' || m.includes('veo'))
                return 0.05;
            if (m.includes('imagen'))
                return 0.03;
            return 0.03;
        }
        if (p === 'openai') {
            if (mediaType === 'video_animation' || m.includes('sora'))
                return 0.10;
            if (m.includes('dall-e-3'))
                return 0.08;
            return 0.04;
        }
        if (p === 'qwen' || p === 'dashscope') {
            if (mediaType === 'video_animation' || m.includes('wanx') || m.includes('wan2'))
                return 0.04;
            return 0.02;
        }
        if (p === 'pollinations' || p === 'local') {
            return 0.00;
        }
        if (p === 'acp' || p.startsWith('acp/') || p === 'antigravity' || p === 'agy') {
            return 0.00;
        }
        return 0.03;
    }
    async trackMediaUsage(provider, mediaType, model, quantityUnits = 1, onWarning = null) {
        this.config = loadConfig();
        this.budget = this.config.tokenBudget || { enabled: false };
        this.applyEnforcedTaskLimit();
        const unitPrice = this.getMediaPricing(provider, model, mediaType);
        const safeUnits = Number.isFinite(quantityUnits) ? Math.max(0, Number(quantityUnits)) : 1;
        const cost = unitPrice * safeUnits;
        const equivalentTokens = Math.round(cost / 0.000002);
        this.taskTokens += equivalentTokens;
        this.sessionTokens = (this.sessionTokens || 0) + equivalentTokens;
        this.taskCostUsd += cost;
        this.sessionCostUsd = (this.sessionCostUsd || 0) + cost;
        const { daily } = await withUsageLock(async () => {
            const cumulative = await this.getCumulativeUsage();
            const daily = await this.getDailyUsage();
            daily.totalTokens += equivalentTokens;
            daily.totalCalls += 1;
            daily.totalCostUsd = (daily.totalCostUsd || 0) + cost;
            await this.saveDailyUsage(daily);
            cumulative.totalTokens += equivalentTokens;
            cumulative.totalCalls += 1;
            cumulative.totalCostUsd = (cumulative.totalCostUsd || 0) + cost;
            await this.saveCumulativeUsage(cumulative);
            return { daily };
        });
        if (!this.budget.enabled) {
            return { allowed: true, used: daily.totalTokens, costUsd: daily.totalCostUsd, taskCostUsd: this.taskCostUsd, equivalentTokens };
        }
        if (this.budget.maxCostUsd && daily.totalCostUsd > this.budget.maxCostUsd) {
            if (this.budget.hardStop) {
                return {
                    allowed: false,
                    reason: `BYOK Monetary Kill-Switch Activated: Media generation cost ($${cost.toFixed(2)}) pushes total spend to $${daily.totalCostUsd.toFixed(2)}, exceeding your $${this.budget.maxCostUsd.toFixed(2)} limit.`,
                    used: daily.totalTokens,
                    costUsd: daily.totalCostUsd,
                    taskCostUsd: this.taskCostUsd,
                    equivalentTokens
                };
            }
        }
        await this.checkAndTriggerAlerts(daily, onWarning);
        return { allowed: true, used: daily.totalTokens, costUsd: daily.totalCostUsd, taskCostUsd: this.taskCostUsd, equivalentTokens };
    }
    async checkAndTriggerAlerts(daily, onWarning = null) {
        if (!this.budget.enabled)
            return;
        const alertThreshold = this.budget.alertThresholdTokens
            ? Number(this.budget.alertThresholdTokens)
            : (this.budget.maxTokensPerDay && this.budget.warningThreshold ? this.budget.maxTokensPerDay * this.budget.warningThreshold : null);
        if (alertThreshold && alertThreshold > 0 && daily.totalTokens >= alertThreshold && !daily.alertSent) {
            daily.alertSent = true;
            await this.saveDailyUsage(daily);
            const msg = `△ Token Budget Alert: Your BYOK usage has reached ${daily.totalTokens.toLocaleString()} tokens (Threshold: ${alertThreshold.toLocaleString()}).`;
            if (onWarning) {
                onWarning(msg);
            }
        }
    }
    ensureUsageDir() {
        if (!fs.existsSync(USAGE_DIR)) {
            fs.mkdirSync(USAGE_DIR, { recursive: true });
        }
    }
    getDailyFile() {
        return path.join(USAGE_DIR, `${localDateKey()}.json`);
    }
    getCumulativeFile() {
        return path.join(USAGE_DIR, 'byok_cumulative.json');
    }
    async getDailyUsage() {
        const file = this.getDailyFile();
        if (fs.existsSync(file)) {
            try {
                return JSON.parse(fs.readFileSync(file, 'utf8'));
            }
            catch {
                // Parse error fallback
            }
        }
        return { date: localDateKey(), totalTokens: 0, totalCalls: 0, totalCostUsd: 0 };
    }
    async getCumulativeUsage() {
        const file = this.getCumulativeFile();
        if (fs.existsSync(file)) {
            try {
                return JSON.parse(fs.readFileSync(file, 'utf8'));
            }
            catch {
                // Parse error fallback
            }
        }
        let totalTokens = 0;
        let totalCalls = 0;
        let totalCostUsd = 0;
        try {
            if (fs.existsSync(USAGE_DIR)) {
                const files = fs.readdirSync(USAGE_DIR);
                for (const f of files) {
                    if (/^\d{4}-\d{2}-\d{2}\.json$/.test(f)) {
                        try {
                            const data = JSON.parse(fs.readFileSync(path.join(USAGE_DIR, f), 'utf8'));
                            totalTokens += (data.totalTokens || 0);
                            totalCalls += (data.totalCalls || 0);
                            totalCostUsd += (data.totalCostUsd || 0);
                        }
                        catch {
                            // Ignore single unreadable file
                        }
                    }
                }
            }
        }
        catch {
            // Ignore scan failure
        }
        const initialCumulative = { totalTokens, totalCalls, totalCostUsd, backfilled: true, lastUpdated: new Date().toISOString() };
        try {
            writeUsageFile(file, initialCumulative);
        }
        catch {
            // Ignore initial write error
        }
        return initialCumulative;
    }
    async saveDailyUsage(usage) {
        writeUsageFile(this.getDailyFile(), usage);
    }
    async saveCumulativeUsage(usage) {
        writeUsageFile(this.getCumulativeFile(), usage);
    }
    async resetDailyUsage() {
        await withUsageLock(async () => {
            fs.rmSync(this.getDailyFile(), { force: true });
        });
    }
    async resetCumulativeUsage() {
        await withUsageLock(async () => {
            fs.rmSync(this.getCumulativeFile(), { force: true });
        });
    }
    async getReportedUsage() {
        const daily = await this.getDailyUsage();
        const cumulative = await this.getCumulativeUsage();
        return {
            usedTokens: daily.totalTokens,
            dailyTokens: daily.totalTokens,
            taskTokens: this.taskTokens,
            sessionTokens: this.sessionTokens || this.taskTokens || 0,
            lifetimeTokens: cumulative.totalTokens,
            costUsd: daily.totalCostUsd,
            taskCostUsd: this.taskCostUsd,
            sessionCostUsd: this.sessionCostUsd || this.taskCostUsd || 0,
            lifetimeCostUsd: cumulative.totalCostUsd,
            isDemo: false
        };
    }
    canAffordAnotherStep() {
        const limit = this.budget && this.budget.enabled && this.budget.hardStop
            ? Number(this.budget.maxTokensPerTask || 0)
            : 0;
        if (!limit)
            return { allowed: true, used: this.taskTokens, limit: 0, projected: this.taskTokens };
        const step = this.largestStepTokens || 0;
        const projected = this.taskTokens + step;
        if (step > 0 && projected > limit) {
            return {
                allowed: false,
                reason: `Stopping before the next step would breach the task ceiling: ${this.taskTokens.toLocaleString()} used, `
                    + `the largest step so far was ${step.toLocaleString()}, and ${projected.toLocaleString()} would exceed the ${limit.toLocaleString()} limit.`,
                used: this.taskTokens, limit, projected
            };
        }
        return { allowed: true, used: this.taskTokens, limit, projected };
    }
    extendBudget(extraTokens) {
        if (!Number.isFinite(extraTokens) || extraTokens <= 0)
            return;
        if (this.budget && typeof this.budget === 'object') {
            const current = Number(this.budget.maxTokensPerTask || 0);
            if (current > 0) {
                const next = Math.max(current + extraTokens, this.taskTokens + extraTokens);
                this.budget.maxTokensPerTask = next;
                if (this.enforcedTaskTokenLimit !== null) {
                    this.enforcedTaskTokenLimit = Math.floor(next);
                }
            }
        }
    }
    setEnforcedTaskLimit(limit) {
        this.enforcedTaskTokenLimit = Number.isSafeInteger(limit) && Number(limit) > 0
            ? Number(limit) : null;
        this.applyEnforcedTaskLimit();
    }
    applyEnforcedTaskLimit() {
        const limit = this.enforcedTaskTokenLimit;
        if (limit === null)
            return;
        this.budget = {
            ...this.budget,
            enabled: true,
            hardStop: true,
            maxTokensPerTask: limit
        };
    }
    resetTask() {
        this.enforcedTaskTokenLimit = null;
        this.taskTokens = 0;
        this.taskCostUsd = 0;
        this.largestStepTokens = 0;
    }
    resetSession() {
        this.enforcedTaskTokenLimit = null;
        this.sessionTokens = 0;
        this.sessionCostUsd = 0;
        this.taskTokens = 0;
        this.taskCostUsd = 0;
        this.largestStepTokens = 0;
    }
    reset() {
        this.resetSession();
    }
    settle(extra, daily, cumulative) {
        return {
            usedTokens: daily.totalTokens,
            dailyTokens: daily.totalTokens,
            dailyCostUsd: daily.totalCostUsd || 0,
            dailyLimit: Number(this.budget && this.budget.maxTokensPerDay) || 0,
            sessionTokens: this.sessionTokens || this.taskTokens || 0,
            sessionCostUsd: this.sessionCostUsd || this.taskCostUsd || 0,
            taskTokens: this.taskTokens,
            taskCostUsd: this.taskCostUsd,
            taskLimit: Number(this.budget && this.budget.maxTokensPerTask) || 0,
            lifetimeTokens: cumulative.totalTokens,
            lifetimeCostUsd: cumulative.totalCostUsd,
            costUsd: daily.totalCostUsd || 0,
            used: this.taskTokens,
            allowed: true,
            ...extra
        };
    }
    async trackUsage(promptTokens, completionTokens, onWarning = null, usageDetail = null) {
        this.config = loadConfig();
        this.budget = this.config.tokenBudget || { enabled: false };
        this.applyEnforcedTaskLimit();
        const finite = (v) => (Number.isFinite(v) ? Math.max(0, Number(v)) : 0);
        const pTokens = finite(promptTokens);
        const cTokens = finite(completionTokens);
        let freshInput = pTokens;
        let cachedTokens = 0;
        if (usageDetail) {
            if (usageDetail.uncachedPromptTokens !== undefined) {
                freshInput = finite(usageDetail.uncachedPromptTokens);
                cachedTokens = finite(usageDetail.cachedPromptTokens);
            }
            else if (usageDetail.cachedPromptTokens !== undefined) {
                cachedTokens = finite(usageDetail.cachedPromptTokens);
                if (cachedTokens > pTokens) {
                    freshInput = pTokens;
                }
                else {
                    freshInput = Math.max(0, pTokens - cachedTokens);
                }
            }
        }
        const freshStep = freshInput + cTokens;
        this.taskTokens += freshStep;
        this.sessionTokens = (this.sessionTokens || 0) + freshStep;
        this.largestStepTokens = Math.max(this.largestStepTokens || 0, freshStep);
        const cost = this.calculateCost(pTokens, cTokens, usageDetail);
        this.taskCostUsd += cost;
        this.sessionCostUsd = (this.sessionCostUsd || 0) + cost;
        const { daily, cumulative } = await withUsageLock(async () => {
            const cumulative = await this.getCumulativeUsage();
            const daily = await this.getDailyUsage();
            daily.totalTokens += freshStep;
            daily.totalCalls += 1;
            daily.totalCostUsd = (daily.totalCostUsd || 0) + cost;
            if (cachedTokens > 0) {
                daily.cachedTokens = (daily.cachedTokens || 0) + cachedTokens;
            }
            await this.saveDailyUsage(daily);
            cumulative.totalTokens += freshStep;
            cumulative.totalCalls += 1;
            cumulative.totalCostUsd = (cumulative.totalCostUsd || 0) + cost;
            if (cachedTokens > 0) {
                cumulative.cachedTokens = (cumulative.cachedTokens || 0) + cachedTokens;
            }
            await this.saveCumulativeUsage(cumulative);
            return { daily, cumulative };
        });
        const governanceBudget = getEnterpriseGovernanceControls().budget;
        const effectiveEnabled = Boolean(this.budget.enabled || governanceBudget);
        if (!effectiveEnabled) {
            return this.settle({ allowed: true }, daily, cumulative);
        }
        const minLimit = (a, b) => {
            const aOk = typeof a === 'number' && Number.isFinite(a) && a > 0;
            const bOk = typeof b === 'number' && Number.isFinite(b) && b > 0;
            if (aOk && bOk)
                return Math.min(a, b);
            if (aOk)
                return a;
            if (bOk)
                return b;
            return undefined;
        };
        const effMaxCostUsd = minLimit(this.budget.maxCostUsd, governanceBudget?.maxCostUsd);
        const effMaxTokensPerTask = minLimit(this.budget.maxTokensPerTask, governanceBudget?.maxTokensPerTask);
        const effMaxTokensPerDay = minLimit(this.budget.maxTokensPerDay, governanceBudget?.maxTokensPerDay);
        const effHardStop = Boolean(this.budget.hardStop || governanceBudget?.hardStop);
        if (effMaxCostUsd && daily.totalCostUsd > effMaxCostUsd) {
            if (effHardStop) {
                return this.settle({
                    allowed: false,
                    reason: `Monetary budget limit reached: $${daily.totalCostUsd.toFixed(2)} spent exceeds the $${effMaxCostUsd.toFixed(2)} cap.`
                }, daily, cumulative);
            }
        }
        if (effMaxTokensPerTask && this.taskTokens > effMaxTokensPerTask) {
            if (effHardStop) {
                return this.settle({
                    allowed: false,
                    reason: `Task token budget reached: ${this.taskTokens.toLocaleString()} of ${Number(effMaxTokensPerTask).toLocaleString()} tokens for this task.`,
                    limit: effMaxTokensPerTask
                }, daily, cumulative);
            }
        }
        if (effMaxTokensPerDay && daily.totalTokens > effMaxTokensPerDay) {
            if (effHardStop) {
                return this.settle({
                    allowed: false,
                    reason: `Daily token budget reached: ${daily.totalTokens.toLocaleString()} of ${Number(effMaxTokensPerDay).toLocaleString()} tokens used today.`,
                    limit: effMaxTokensPerDay
                }, daily, cumulative);
            }
        }
        await this.checkAndTriggerAlerts(daily, onWarning);
        return this.settle({ allowed: true }, daily, cumulative);
    }
}
