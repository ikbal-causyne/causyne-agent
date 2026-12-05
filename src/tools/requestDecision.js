import crypto from 'node:crypto';
import { safeDisplay } from '../tui/text.js';
const KINDS = new Set(['architecture', 'product', 'data', 'security', 'workflow', 'other']);
function text(value, name, limit) {
    if (typeof value !== 'string')
        throw new Error(`${name} must be a string`);
    const cleaned = safeDisplay(value).replace(/\s+/g, ' ').trim();
    if (!cleaned)
        throw new Error(`${name} must not be empty`);
    if (cleaned.length > limit)
        throw new Error(`${name} exceeds ${limit} characters`);
    return cleaned;
}
function normalizeOptions(rawOptions, prefix) {
    if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > 4) {
        throw new Error(`${prefix} must contain 2-4 choices`);
    }
    const ids = new Set();
    return rawOptions.map((raw, index) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error(`${prefix}[${index}] must be an object`);
        }
        const option = raw;
        const id = text(option.id ?? `option-${index + 1}`, `${prefix}[${index}].id`, 48);
        if (ids.has(id))
            throw new Error(`Duplicate option id: ${id}`);
        ids.add(id);
        return {
            id,
            label: text(option.label, `${prefix}[${index}].label`, 80),
            description: text(option.description, `${prefix}[${index}].description`, 240),
            ...(option.recommended === true ? { recommended: true } : {})
        };
    });
}
function normalizeRequest(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('Decision arguments must be an object');
    }
    const kind = String(args.kind ?? 'other');
    if (!KINDS.has(kind))
        throw new Error('kind is invalid');
    let normalizedQuestions;
    if (Array.isArray(args.questions) && args.questions.length > 0) {
        if (args.questions.length > 4)
            throw new Error('questions must contain 1-4 items');
        normalizedQuestions = args.questions.map((rawQ, qIdx) => {
            if (!rawQ || typeof rawQ !== 'object' || Array.isArray(rawQ)) {
                throw new Error(`questions[${qIdx}] must be an object`);
            }
            const q = rawQ;
            return {
                id: text(q.id ?? `q-${qIdx + 1}`, `questions[${qIdx}].id`, 48),
                header: text(q.header ?? args.header ?? `Decision ${qIdx + 1}`, `questions[${qIdx}].header`, 48),
                question: text(q.question, `questions[${qIdx}].question`, 500),
                ...(typeof q.reason === 'string' && q.reason.trim()
                    ? { reason: text(q.reason, `questions[${qIdx}].reason`, 500) }
                    : {}),
                ...(q.multiSelect === true ? { multiSelect: true } : {}),
                allowCustom: true,
                options: normalizeOptions(q.options, `questions[${qIdx}].options`)
            };
        });
    }
    const firstQuestion = normalizedQuestions?.[0];
    const options = firstQuestion
        ? firstQuestion.options
        : normalizeOptions(args.options, 'options');
    const header = firstQuestion
        ? firstQuestion.header
        : text(args.header, 'header', 48);
    const question = firstQuestion
        ? firstQuestion.question
        : text(args.question, 'question', 500);
    const reason = typeof args.reason === 'string' && args.reason.trim()
        ? text(args.reason, 'reason', 500)
        : (firstQuestion?.reason || 'This choice shapes the direction and trade-offs of the implementation.');
    return {
        id: crypto.randomUUID(),
        kind,
        header,
        question,
        reason,
        options,
        allowCustom: true,
        ...(args.multiSelect === true || firstQuestion?.multiSelect === true ? { multiSelect: true } : {}),
        ...(normalizedQuestions && normalizedQuestions.length > 1 ? { questions: normalizedQuestions } : {})
    };
}
export const requestDecision = {
    schema: {
        name: 'request_decision',
        description: 'Pause and show an interactive multiple-choice decision card in chat whenever a significant architecture choice, breaking/destructive change, confirmation, or genuinely underspecified multi-step request needs user direction. '
            + 'Always use this tool instead of listing clarifying questions in plain text. '
            + 'Provide 3 concise options (2-4 allowed) with the recommended option first (`recommended: true`); the UI automatically appends an interactive "Other" free-text option below your choices so the user can type custom instructions. '
            + 'Do NOT call this for casual conversation, quick factual questions, obvious single-file fixes, or when the user already specified their direction clearly. This is a product/architecture decision, not a tool permission prompt.',
        parameters: {
            type: 'object',
            properties: {
                kind: { type: 'string', enum: ['architecture', 'product', 'data', 'security', 'workflow', 'other'] },
                header: { type: 'string', description: 'Short decision label, at most 48 characters (e.g. "Architecture", "Database", "Confirmation").' },
                question: { type: 'string', description: 'One clear, specific question the user should decide.' },
                reason: { type: 'string', description: 'Brief context on why this choice has significant or durable consequences.' },
                multiSelect: { type: 'boolean', description: 'Set true only when the user may choose multiple options simultaneously.' },
                options: {
                    type: 'array', minItems: 2, maxItems: 4,
                    description: '2-4 concrete options (prefer 3). Do not include an "Other" option; the UI adds "Other" automatically.',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'string' },
                            label: { type: 'string' },
                            description: { type: 'string' },
                            recommended: { type: 'boolean' }
                        },
                        required: ['id', 'label', 'description'],
                        additionalProperties: false
                    }
                },
                questions: {
                    type: 'array', minItems: 1, maxItems: 4,
                    description: 'Optional batch of 1-4 related clarifying questions shown as one stepped card.',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'string' },
                            header: { type: 'string' },
                            question: { type: 'string' },
                            reason: { type: 'string' },
                            multiSelect: { type: 'boolean' },
                            options: {
                                type: 'array', minItems: 2, maxItems: 4,
                                items: {
                                    type: 'object',
                                    properties: {
                                        id: { type: 'string' },
                                        label: { type: 'string' },
                                        description: { type: 'string' },
                                        recommended: { type: 'boolean' }
                                    },
                                    required: ['id', 'label', 'description'],
                                    additionalProperties: false
                                }
                            }
                        },
                        required: ['header', 'question', 'options'],
                        additionalProperties: false
                    }
                }
            },
            required: ['kind', 'header', 'question', 'reason', 'options'],
            additionalProperties: false
        }
    },
    async execute(args, context = {}) {
        try {
            if (!context?.parentLoop || typeof context.parentLoop.requestDecision !== 'function') {
                return { success: false, error: 'Structured decisions require an active Causyne session' };
            }
            const request = normalizeRequest(args);
            const answer = await context.parentLoop.requestDecision(request);
            if (!answer)
                return { success: false, error: 'The user skipped or dismissed the decision without choosing an option' };
            return { success: true, output: JSON.stringify(answer), decision: answer };
        }
        catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    }
};
