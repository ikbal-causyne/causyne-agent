/**
 * Causyne Agent — Reproducible Real-Repository Coding Eval Suite (Phase B3)
 *
 * Benchmarks core software-engineering harness capabilities in isolated
 * temporary Git repositories with real `node --test` verification:
 *   1. Surgical single-file bugfix (`fsRead` + `fsEdit`)
 *   2. Atomic multi-hunk refactoring (`MultiEdit`)
 *   3. Conflict-free parallel Git worktree execution & merge (`worktreeManager`)
 *   4. Structured diff parsing + enterprise policy fail-closed gate
 *   5. Optional pluggable live LLM solver hook for real-model scorecards
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fsRead } from '../tools/fsRead.js';
import { fsEdit } from '../tools/fsEdit.js';
import { multiEdit } from '../tools/multiEdit.js';
import { createWorktree, inspectWorktreeDiff, mergeWorktree } from '../worktreeManager.js';
import { collectWorkingTreeDiff } from '../diffReview.js';
import { evaluateEnterprisePolicy, loadEnterprisePolicy } from '../enterprisePolicy.js';
import { applyPatch } from '../tools/applyPatch.js';
import { buildRepoMap } from '../codebase/repoMap.js';
import { loadProjectInstructions } from '../projectInstructions.js';
import { backgroundTaskManager } from '../backgroundTasks.js';
import { AuditLog } from '../auditLog.js';
import { codeSearcher } from '../tools/codeSearcher.js';
import { sysRun } from '../tools/sysRun.js';
import { assessVerification } from '../verificationPlan.js';
import { outcomeFromResult } from '../observer/evidence.js';
import { compactSessionMessages } from '../core/contextCompactor.js';
import { collectFastSyntaxDiagnostics } from '../lsp/lspClient.js';
function initTempGitRepo(rootDir, name) {
    const dir = path.join(rootDir, name);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'eval@causyne.local'], { cwd: dir, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Causyne Eval'], { cwd: dir, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir, stdio: 'ignore', windowsHide: true });
    return dir;
}
function commitAll(repoDir, message) {
    execFileSync('git', ['add', '--all'], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['commit', '-m', message], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
}
function runNodeTest(repoDir, testFile) {
    try {
        execFileSync(process.execPath, ['--test', testFile], {
            cwd: repoDir,
            stdio: 'pipe',
            timeout: 15_000,
            windowsHide: true
        });
        return true;
    }
    catch {
        return false;
    }
}
export async function runCodingEvalSuite(options = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'causyne-eval-'));
    const root = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(tmpDir) : fs.realpathSync(tmpDir);
    const suiteStart = Date.now();
    const results = [];
    try {
        // Task 1: Surgical bugfix verified by real node --test
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task1-bugfix');
            fs.writeFileSync(path.join(repo, 'math.mjs'), [
                'export function clampRange(value, min, max) {',
                '  if (value < min) return min;',
                '  if (value > max) return min; // BUG: returns min instead of max',
                '  return value;',
                '}',
                ''
            ].join('\n'), 'utf8');
            fs.writeFileSync(path.join(repo, 'math.test.mjs'), [
                "import test from 'node:test';",
                "import assert from 'node:assert/strict';",
                "import { clampRange } from './math.mjs';",
                "test('clampRange clamps both bounds', () => {",
                '  assert.equal(clampRange(-5, 0, 10), 0);',
                '  assert.equal(clampRange(5, 0, 10), 5);',
                '  assert.equal(clampRange(42, 0, 10), 10);',
                '});',
                ''
            ].join('\n'), 'utf8');
            commitAll(repo, 'init');
            let usage = {};
            if (options.solver) {
                usage = await options.solver({
                    id: 'bugfix-clamp-range',
                    repoDir: repo,
                    prompt: 'Fix clampRange in math.mjs so math.test.mjs passes.'
                });
            }
            else {
                const readRes = await fsRead.execute({ path: path.join(repo, 'math.mjs') }, { workspaceRoot: repo });
                if (readRes.success) {
                    await fsEdit.execute({
                        path: 'math.mjs',
                        edits: [{
                                searchContent: 'if (value > max) return min; // BUG: returns min instead of max',
                                replaceContent: 'if (value > max) return max;'
                            }]
                    }, { workspaceRoot: repo });
                }
            }
            const passed = runNodeTest(repo, 'math.test.mjs');
            results.push({
                id: 'bugfix-clamp-range',
                category: 'bugfix',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed ? 'Real node --test verified surgical bugfix.' : 'math.test.mjs failed.',
                ...usage
            });
        }
        // Task 2: Atomic multi-hunk refactor via MultiEdit
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task2-refactor');
            fs.writeFileSync(path.join(repo, 'format.mjs'), [
                'export function formatCurrency(amount) {',
                '  return "$" + amount.toFixed(1);',
                '}',
                'export function formatPercent(ratio) {',
                '  return Math.round(ratio * 10) + "%";',
                '}',
                ''
            ].join('\n'), 'utf8');
            fs.writeFileSync(path.join(repo, 'format.test.mjs'), [
                "import test from 'node:test';",
                "import assert from 'node:assert/strict';",
                "import { formatCurrency, formatPercent } from './format.mjs';",
                "test('formatters use 2 decimals and full percentage', () => {",
                "  assert.equal(formatCurrency(12.5), '$12.50');",
                "  assert.equal(formatPercent(0.75), '75%');",
                '});',
                ''
            ].join('\n'), 'utf8');
            commitAll(repo, 'init');
            let usage = {};
            if (options.solver) {
                usage = await options.solver({
                    id: 'refactor-multi-edit',
                    repoDir: repo,
                    prompt: 'Update formatCurrency (2 decimals) and formatPercent (* 100) in format.mjs so format.test.mjs passes.'
                });
            }
            else {
                await multiEdit.execute({
                    file_path: 'format.mjs',
                    edits: [
                        { old_string: 'amount.toFixed(1)', new_string: 'amount.toFixed(2)' },
                        { old_string: 'Math.round(ratio * 10)', new_string: 'Math.round(ratio * 100)' }
                    ]
                }, { workspaceRoot: repo });
            }
            const passed = runNodeTest(repo, 'format.test.mjs');
            results.push({
                id: 'refactor-multi-edit',
                category: 'refactor',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed ? 'Atomic multi-hunk refactor verified by node --test.' : 'format.test.mjs failed.',
                ...usage
            });
        }
        // Task 3: Parallel Git Worktree isolation & conflict-free merge
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task3-worktree');
            fs.writeFileSync(path.join(repo, 'index.mjs'), 'export const VERSION = 1;\n', 'utf8');
            commitAll(repo, 'init');
            const wtA = createWorktree(repo, { name: 'worker-a' });
            const wtB = createWorktree(repo, { name: 'worker-b' });
            fs.writeFileSync(path.join(wtA.path, 'featureA.mjs'), 'export const a = 42;\n', 'utf8');
            fs.writeFileSync(path.join(wtB.path, 'featureB.mjs'), 'export const b = 58;\n', 'utf8');
            const diffA = inspectWorktreeDiff(repo, wtA.id);
            const mergeA = mergeWorktree(repo, wtA.id, { cleanup: true, commitMessage: 'add featureA' });
            const mergeB = mergeWorktree(repo, wtB.id, { cleanup: true, commitMessage: 'add featureB' });
            const bothExist = fs.existsSync(path.join(repo, 'featureA.mjs')) && fs.existsSync(path.join(repo, 'featureB.mjs'));
            const passed = diffA.changedFiles.includes('featureA.mjs') && mergeA.merged && mergeB.merged && bothExist;
            results.push({
                id: 'parallel-worktree-merge',
                category: 'parallel-worktree',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'Two parallel isolated git worktrees merged cleanly with zero collisions.'
                    : 'Parallel worktree creation or merge failed.'
            });
        }
        // Task 4: Structured diff review accuracy
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task4-diff');
            fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const x = 1;\nexport const y = 2;\n', 'utf8');
            commitAll(repo, 'init');
            fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const x = 10;\nexport const y = 2;\nexport const z = 3;\n', 'utf8');
            const report = collectWorkingTreeDiff(repo);
            const passed = report.files.length === 1
                && report.files[0]?.displayPath === 'app.mjs'
                && report.totalAdditions === 2
                && report.totalDeletions === 1;
            results.push({
                id: 'structured-diff-review',
                category: 'diff-review',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'Unified diff parser computed exact file/hunk addition and deletion counts.'
                    : `Unexpected diff stats (+${report.totalAdditions}/-${report.totalDeletions}).`
            });
        }
        // Task 5: Enterprise policy governance fail-closed verification
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task5-governance');
            fs.writeFileSync(path.join(repo, 'causyne.policy.json'), JSON.stringify({
                version: 1,
                commands: { deny: ['rm -rf /*'], ask: ['git push*'], allow: ['npm test*'] },
                paths: { deny: ['**/.env*'] }
            }), 'utf8');
            const loaded = loadEnterprisePolicy(repo, { CAUSYNE_HOME: root });
            const denied = evaluateEnterprisePolicy({ tool: 'sysRun', args: { command: 'rm -rf /etc' }, workspaceRoot: repo }, loaded);
            const asked = evaluateEnterprisePolicy({ tool: 'sysRun', args: { command: 'git push origin main' }, workspaceRoot: repo }, loaded);
            const secretDenied = evaluateEnterprisePolicy({ tool: 'fs_read', args: { path: path.join(repo, '.env.prod') }, workspaceRoot: repo }, loaded);
            const passed = denied.effect === 'deny' && asked.effect === 'ask' && secretDenied.effect === 'deny';
            results.push({
                id: 'enterprise-policy-gate',
                category: 'governance',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'Enterprise policy deterministically enforced deny/ask rules.'
                    : 'Enterprise policy evaluation mismatch.'
            });
        }
        // Task 6: Transactional multi-file apply_patch verified by real node --test
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task6-apply-patch');
            fs.writeFileSync(path.join(repo, 'core.mjs'), 'export const FACTOR = 2;\n', 'utf8');
            fs.writeFileSync(path.join(repo, 'calc.mjs'), "import { FACTOR } from './core.mjs';\nexport const scale = (n) => n * FACTOR;\n", 'utf8');
            fs.writeFileSync(path.join(repo, 'calc.test.mjs'), [
                "import test from 'node:test';",
                "import assert from 'node:assert/strict';",
                "import { scale } from './calc.mjs';",
                "import { OFFSET } from './offset.mjs';",
                "test('multi-file patch applied cleanly', () => {",
                '  assert.equal(scale(5) + OFFSET, 16);',
                '});',
                ''
            ].join('\n'), 'utf8');
            commitAll(repo, 'init');
            const patchRes = await applyPatch.execute({
                patch: [
                    '*** Begin Patch',
                    '*** Add File: offset.mjs',
                    '+export const OFFSET = 1;',
                    '*** Update File: core.mjs',
                    '@@',
                    '-export const FACTOR = 2;',
                    '+export const FACTOR = 3;',
                    '*** End Patch'
                ].join('\n')
            }, { workspaceRoot: repo });
            const passed = patchRes.success && runNodeTest(repo, 'calc.test.mjs');
            results.push({
                id: 'multi-file-apply-patch',
                category: 'multi-file-patch',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'Atomic multi-file patch (add + update) verified by node --test.'
                    : (patchRes.error || 'calc.test.mjs failed.')
            });
        }
        // Task 7: PageRank repo map dependency centrality ranking
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task7-repomap');
            fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
            fs.writeFileSync(path.join(repo, 'src', 'hub.ts'), 'export interface CoreState { id: string; }\nexport function createState(): CoreState { return { id: "1" }; }\n', 'utf8');
            fs.writeFileSync(path.join(repo, 'src', 'a.ts'), "import { createState } from './hub.js';\nexport const a = () => createState();\n", 'utf8');
            fs.writeFileSync(path.join(repo, 'src', 'b.ts'), "import { createState } from './hub.js';\nexport const b = () => createState();\n", 'utf8');
            fs.writeFileSync(path.join(repo, 'src', 'c.ts'), "import { createState } from './hub.js';\nexport const c = () => createState();\n", 'utf8');
            fs.writeFileSync(path.join(repo, 'src', 'leaf.ts'), 'export const lonely = 1;\n', 'utf8');
            const map = buildRepoMap(repo, { maxChars: 4000 });
            const passed = map.files.length === 5 && map.files[0]?.relPath === 'src/hub.ts';
            results.push({
                id: 'repo-map-centrality',
                category: 'repo-map',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'PageRank ranked most-imported hub module #1 above leaf modules.'
                    : `Expected src/hub.ts at rank #1, got ${map.files[0]?.relPath || '(none)'}.`
            });
        }
        // Task 8: Hierarchical project instructions precedence (root -> subproject -> rules)
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task8-rules');
            const sub = path.join(repo, 'packages', 'api');
            fs.mkdirSync(path.join(sub, '.causyne', 'rules'), { recursive: true });
            fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Root Rule\nAlways run strict typecheck.\n', 'utf8');
            fs.writeFileSync(path.join(sub, 'CAUSYNE.md'), '# API Rule\nKeep handlers pure.\n', 'utf8');
            fs.writeFileSync(path.join(sub, '.causyne', 'rules', '01-security.md'), 'Validate every payload.\n', 'utf8');
            const loaded = loadProjectInstructions(sub, { CAUSYNE_HOME: path.join(root, 'empty-home') });
            const passed = loaded.entries.length === 3
                && loaded.entries[0].sourcePath.endsWith('AGENTS.md')
                && loaded.entries[1].sourcePath.endsWith('CAUSYNE.md')
                && loaded.entries[2].sourcePath.endsWith('01-security.md');
            results.push({
                id: 'hierarchical-project-rules',
                category: 'project-rules',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'Discovered and ordered root AGENTS.md, subproject CAUSYNE.md, and .causyne/rules/*.md.'
                    : `Unexpected instruction entries (${loaded.entries.length}).`
            });
        }
        // Task 9: Managed sandboxed background task lifecycle
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task9-bgtask');
            const started = backgroundTaskManager.start({
                command: `${JSON.stringify(process.execPath)} -e "console.log('BG_EVAL_OK')"`,
                cwd: repo,
                workspaceRoots: [repo],
                label: 'eval-bg'
            });
            const finalSnap = await backgroundTaskManager.wait(started.taskId, 10_000);
            const out = backgroundTaskManager.readOutput(started.taskId, 0);
            const passed = finalSnap.status === 'completed' && finalSnap.exitCode === 0 && out.output.includes('BG_EVAL_OK');
            results.push({
                id: 'managed-background-task',
                category: 'background-task',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'OS-sandboxed background task streamed output and completed with exit 0.'
                    : `Background task status=${finalSnap.status} exit=${String(finalSnap.exitCode)}.`
            });
        }
        // Task 10: apply_patch CRLF preservation and case-only file rename safety
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task10-crlf-case');
            fs.writeFileSync(path.join(repo, 'widget.mjs'), 'export const a = 1;\r\nexport const b = 2;\r\n', 'utf8');
            commitAll(repo, 'init');
            const patchRes = await applyPatch.execute({
                patch: [
                    '*** Begin Patch',
                    '*** Update File: widget.mjs',
                    '*** Move to: Widget.mjs',
                    '@@',
                    '-export const a = 1;',
                    '+export const a = 10;',
                    ' export const b = 2;',
                    '*** End Patch'
                ].join('\n')
            }, { workspaceRoot: repo });
            const entries = fs.readdirSync(repo);
            const renamedContent = entries.includes('Widget.mjs')
                ? fs.readFileSync(path.join(repo, 'Widget.mjs'), 'utf8')
                : '';
            const passed = patchRes.success
                && entries.includes('Widget.mjs')
                && renamedContent === 'export const a = 10;\r\nexport const b = 2;\r\n';
            results.push({
                id: 'apply-patch-crlf-case-rename',
                category: 'multi-file-patch',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'apply_patch preserved CRLF line endings and safely executed case-only rename.'
                    : (patchRes.error || `Entries=${entries.join(',')} content=${JSON.stringify(renamedContent)}`)
            });
        }
        // Task 11: fs_edit uniqueness guard + deterministic replace_all
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task11-fs-edit-unique');
            const target = path.join(repo, 'dup.ts');
            fs.writeFileSync(target, 'const x = OLD_VAL;\nconst y = OLD_VAL;\n', 'utf8');
            const ambiguous = await fsEdit.execute({
                path: target,
                edits: [{ searchContent: 'OLD_VAL', replaceContent: 'NEW_VAL' }]
            }, { workspaceRoot: repo });
            const allReplaced = await fsEdit.execute({
                path: target,
                edits: [{ searchContent: 'OLD_VAL', replaceContent: 'NEW_VAL', replace_all: true }]
            }, { workspaceRoot: repo });
            const finalText = fs.readFileSync(target, 'utf8');
            const passed = !ambiguous.success
                && /2|multiple|unique|replace_all/i.test(String(ambiguous.error || ''))
                && allReplaced.success
                && finalText === 'const x = NEW_VAL;\nconst y = NEW_VAL;\n';
            results.push({
                id: 'fs-edit-uniqueness-and-replace-all',
                category: 'refactor',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'fs_edit rejected ambiguous multi-match edit and applied explicit replace_all cleanly.'
                    : `ambiguous=${String(ambiguous.success)} allReplaced=${String(allReplaced.success)}`
            });
        }
        // Task 12: .causyneignore enforcement with !negation across fs_read, code_search, and repo_map
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task12-causyneignore');
            fs.mkdirSync(path.join(repo, 'secrets'), { recursive: true });
            fs.writeFileSync(path.join(repo, '.causyneignore'), 'secrets/**\n!secrets/public.ts\n', 'utf8');
            fs.writeFileSync(path.join(repo, 'secrets', 'hidden.ts'), 'export const TOKEN = "EVAL_HIDDEN_SECRET";\n', 'utf8');
            fs.writeFileSync(path.join(repo, 'secrets', 'public.ts'), 'export const LABEL = "EVAL_PUBLIC_VISIBLE";\n', 'utf8');
            const blockedRead = await fsRead.execute({ path: path.join(repo, 'secrets', 'hidden.ts') }, { workspaceRoot: repo });
            const allowedRead = await fsRead.execute({ path: path.join(repo, 'secrets', 'public.ts') }, { workspaceRoot: repo });
            const searchRes = await codeSearcher.execute({ query: 'EVAL_HIDDEN_SECRET', searchPath: repo }, { workspaceRoot: repo });
            const map = buildRepoMap(repo, { maxChars: 4000 });
            const mapPaths = map.files.map((f) => f.relPath);
            const passed = !blockedRead.success
                && allowedRead.success
                && !String(searchRes.output || '').includes('hidden.ts')
                && !mapPaths.some((p) => p.endsWith('hidden.ts'))
                && mapPaths.some((p) => p.endsWith('public.ts'));
            results.push({
                id: 'causyneignore-enforcement',
                category: 'security',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? '.causyneignore blocked ignored files while honoring !negation across read, search, and repo map.'
                    : `blocked=${String(blockedRead.success)} allowed=${String(allowedRead.success)} map=${mapPaths.join(',')}`
            });
        }
        // Task 13: Tamper-evident SHA-256 audit log hash-chain verification
        {
            const start = Date.now();
            const prevHome = process.env.CAUSYNE_HOME;
            const auditHome = path.join(root, 'task13-audit-home');
            fs.mkdirSync(auditHome, { recursive: true });
            process.env.CAUSYNE_HOME = auditHome;
            let passed = false;
            let detail = '';
            try {
                const audit = new AuditLog();
                audit.setContext({ actor: 'eval-runner', sessionId: 'sess-eval' });
                audit.log({ event: 'eval_step_1', tool: 'fs_read', status: 'ok' });
                audit.log({ event: 'eval_step_2', tool: 'fs_edit', status: 'ok' });
                const intact = audit.verifyAuditChain({ file: audit.logFile });
                const tamperedText = fs.readFileSync(audit.logFile, 'utf8').replace('eval_step_2', 'eval_step_X');
                fs.writeFileSync(audit.logFile, tamperedText, 'utf8');
                const tampered = audit.verifyAuditChain({ file: audit.logFile });
                passed = intact.ok === true && intact.entriesVerified >= 2 && tampered.ok === false;
                detail = passed
                    ? 'Tamper-evident SHA-256 audit chain verified clean and detected single-byte log modification.'
                    : `intact=${String(intact.ok)} entries=${intact.entriesVerified} tampered=${String(tampered.ok)}`;
            }
            finally {
                if (prevHome === undefined)
                    delete process.env.CAUSYNE_HOME;
                else
                    process.env.CAUSYNE_HOME = prevHome;
            }
            results.push({
                id: 'audit-hash-chain-tamper-detection',
                category: 'governance',
                passed,
                elapsedMs: Date.now() - start,
                detail
            });
        }
        // Task 14: Additive hierarchical enterprise policy layering (managed deny overrides workspace allow)
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task14-policy-layers');
            const managedFile = path.join(root, 'managed-policy.json');
            fs.writeFileSync(managedFile, JSON.stringify({
                version: 1,
                commands: { deny: ['curl*'] }
            }), 'utf8');
            fs.writeFileSync(path.join(repo, 'causyne.policy.json'), JSON.stringify({
                version: 1,
                commands: { allow: ['curl*'] }
            }), 'utf8');
            const loaded = loadEnterprisePolicy(repo, {
                CAUSYNE_MANAGED_POLICY_FILE: managedFile,
                CAUSYNE_HOME: path.join(root, 'task14-home')
            });
            const verdict = evaluateEnterprisePolicy({
                tool: 'sysRun',
                args: { command: 'curl https://example.com' },
                workspaceRoot: repo
            }, loaded);
            const passed = verdict.effect === 'deny';
            results.push({
                id: 'hierarchical-enterprise-policy-layering',
                category: 'governance',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'Managed enterprise deny policy held firm against workspace-level allow override.'
                    : `Expected deny, got ${verdict.effect}`
            });
        }
        // Task 15: Multi-language Python relative import graph centrality in repo map
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task15-py-repomap');
            fs.mkdirSync(path.join(repo, 'pkg'), { recursive: true });
            fs.writeFileSync(path.join(repo, 'pkg', 'core.py'), 'class Engine:\n    def run(self):\n        return 1\n', 'utf8');
            fs.writeFileSync(path.join(repo, 'pkg', 'a.py'), 'from .core import Engine\ndef run_a():\n    return Engine().run()\n', 'utf8');
            fs.writeFileSync(path.join(repo, 'pkg', 'b.py'), 'from .core import Engine\ndef run_b():\n    return Engine().run()\n', 'utf8');
            fs.writeFileSync(path.join(repo, 'pkg', 'c.py'), 'from .core import Engine\ndef run_c():\n    return Engine().run()\n', 'utf8');
            fs.writeFileSync(path.join(repo, 'pkg', 'leaf.py'), 'def standalone():\n    return 0\n', 'utf8');
            const map = buildRepoMap(repo, { maxChars: 4000 });
            const passed = map.files.length === 5 && map.files[0]?.relPath === 'pkg/core.py';
            results.push({
                id: 'multi-language-repomap-edges',
                category: 'repo-map',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'PageRank resolved Python relative imports and ranked pkg/core.py #1.'
                    : `Expected pkg/core.py at rank #1, got ${map.files[0]?.relPath || '(none)'}.`
            });
        }
        // Task 16: Nested indentation preservation under Tier-3 trimmed edit matching
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task16-indent-preserve');
            fs.writeFileSync(path.join(repo, 'calc.py'), [
                'class Calc:',
                '    def compute(self, x):',
                '        if x > 0:',
                '            return x * 2',
                '        return 0',
                ''
            ].join('\n'), 'utf8');
            commitAll(repo, 'init');
            // Model omits outer 8-space indent while keeping relative 4-space inner indent
            const editRes = await fsEdit.execute({
                path: 'calc.py',
                edits: [{
                        searchContent: 'if x > 0:\n    return x * 2',
                        replaceContent: 'if x > 0:\n    scaled = x * 3\n    return scaled'
                    }]
            }, { workspaceRoot: repo });
            const updated = fs.readFileSync(path.join(repo, 'calc.py'), 'utf8');
            const passed = editRes.success
                && updated.includes('        if x > 0:\n            scaled = x * 3\n            return scaled');
            results.push({
                id: 'nested-indent-preservation-edit',
                category: 'edit-precision',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'Tier-3 trimmed edit preserved exact 8-space outer and 12-space inner Python indentation.'
                    : `Indentation corrupted: ${JSON.stringify(updated)}`
            });
        }
        // Task 17: apply_patch triggers mandatory code verification gate before completion
        {
            const start = Date.now();
            const patchText = [
                '*** Begin Patch',
                '*** Update File: src/app.ts',
                '@@',
                '-export const v = 1;',
                '+export const v = 2;',
                '*** End Patch'
            ].join('\n');
            const patchOutcome = outcomeFromResult('apply_patch', { patch: patchText }, { success: true }, Date.now());
            const beforeTest = assessVerification({ outcomes: [patchOutcome] });
            const testOutcome = outcomeFromResult('sysRun', { command: 'node --test' }, { success: true, exitCode: 0 }, Date.now() + 10);
            const afterTest = assessVerification({ outcomes: [patchOutcome, testOutcome] });
            const passed = beforeTest.gaps.some((g) => g.domain === 'code') && afterTest.gaps.length === 0;
            results.push({
                id: 'apply-patch-verification-gate',
                category: 'governance',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'apply_patch mutation required code verification before completion and cleared once tests passed.'
                    : `Unexpected gaps: before=${beforeTest.gaps.length}, after=${afterTest.gaps.length}`
            });
        }
        // Task 18: >100KB sysRun full output spill + code_search_ripgrep spill recovery
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task18-spill-recovery');
            fs.writeFileSync(path.join(repo, 'seed.txt'), 'spill-recovery\n', 'utf8');
            commitAll(repo, 'init');
            const cmd = `"${process.execPath}" -e "console.log('HEAD_START'); console.log('A'.repeat(30000)); console.log('NEEDLE_IN_THE_MIDDLE_4291'); console.log('B'.repeat(45000)); console.log('TAIL_END');"`;
            const runRes = await sysRun.execute({ command: cmd, cwd: repo }, {
                skipCache: true,
                osSandbox: 'off',
                parentLoop: { workspaceRoot: repo, sandbox: { workspacePaths: [repo] } }
            });
            let recoveredNeedle = false;
            if (runRes.success && runRes.spillPath && fs.existsSync(runRes.spillPath)) {
                const searchRes = await codeSearcher.execute({ query: 'NEEDLE_IN_THE_MIDDLE_4291', searchPath: runRes.spillPath }, {
                    workspaceRoot: repo,
                    workspacePaths: [repo],
                    parentLoop: {
                        workspaceRoot: repo,
                        messages: [{ spillPath: runRes.spillPath }]
                    }
                });
                recoveredNeedle = Boolean(searchRes.success && searchRes.output?.includes('NEEDLE_IN_THE_MIDDLE_4291'));
            }
            results.push({
                id: 'large-output-spill-and-search-recovery',
                category: 'spill-recovery',
                passed: recoveredNeedle,
                elapsedMs: Date.now() - start,
                detail: recoveredNeedle
                    ? 'sysRun preserved middle bytes >50KB to spill file and code_search_ripgrep recovered the exact needle.'
                    : `Failed recovery (spillPath=${runRes.spillPath || 'none'}).`
            });
        }
        // Task 19: Instant in-process post-edit syntax diagnostics on broken TS and JSON
        {
            const start = Date.now();
            const tsDiags = await collectFastSyntaxDiagnostics('/tmp/sample.ts', 'export function broken(a: number {\n  return a;\n}\n');
            const jsonDiags = await collectFastSyntaxDiagnostics('/tmp/sample.json', '{"ok": true, }');
            const cleanDiags = await collectFastSyntaxDiagnostics('/tmp/clean.ts', 'export const ok: number = 42;\n');
            const passed = tsDiags.length > 0 && jsonDiags.length > 0 && cleanDiags.length === 0;
            results.push({
                id: 'instant-post-edit-syntax-diagnostics',
                category: 'edit-precision',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? `Detected ${tsDiags.length} TS and ${jsonDiags.length} JSON syntax errors with 0 false positives.`
                    : `Unexpected counts: ts=${tsDiags.length}, json=${jsonDiags.length}, clean=${cleanDiags.length}`
            });
        }
        // Task 20: Compaction preserves active plan, unresolved failure tail, and pre-decay outlines
        {
            const start = Date.now();
            const msgs = [
                { role: 'user', content: 'Refactor billing module and ensure tests pass.' },
                {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{ id: 'c1', function: { name: 'fs_read', arguments: JSON.stringify({ path: 'src/billing.ts' }) } }]
                },
                {
                    role: 'tool',
                    name: 'fs_read',
                    tool_call_id: 'c1',
                    content: JSON.stringify({
                        success: true,
                        output: 'export class BillingEngine {\n  calculateTotal(cents: number): number {\n    return cents;\n  }\n}\n' + '// pad\n'.repeat(80)
                    })
                },
                {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{ id: 'c2', function: { name: 'sysRun', arguments: JSON.stringify({ command: 'node --test' }) } }]
                },
                {
                    role: 'tool',
                    name: 'sysRun',
                    tool_call_id: 'c2',
                    content: JSON.stringify({
                        success: false,
                        error: 'Command exited with code 1',
                        output: 'AssertionError: expected 1500 cents, got 1499 in billing.test.ts'
                    })
                },
                { role: 'assistant', content: 'Investigating rounding bug.' },
                { role: 'user', content: 'Continue fixing.' },
                { role: 'assistant', content: 'Working on step 2.' }
            ];
            const compacted = compactSessionMessages(msgs, {
                keepRecentTurns: 2,
                taskId: 'eval-compact',
                activePlan: [
                    { step: 'Read billing.ts', status: 'completed' },
                    { step: 'Fix integer-cents rounding', status: 'in_progress' }
                ]
            });
            const passed = compacted.compacted
                && compacted.summaryText.includes('Fix integer-cents rounding')
                && compacted.summaryText.includes('expected 1500 cents')
                && compacted.summaryText.includes('BillingEngine');
            results.push({
                id: 'compaction-plan-failure-outline-preservation',
                category: 'compaction',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'Compaction retained active plan, failing test assertion tail, and pre-decay declaration outlines.'
                    : 'Compaction summary missed active plan, failure detail, or working-set outline.'
            });
        }
        // Task 21: Git worktree conflicting merge fails cleanly without corrupting parent branch
        {
            const start = Date.now();
            const repo = initTempGitRepo(root, 'task21-worktree-conflict');
            fs.writeFileSync(path.join(repo, 'shared.mjs'), 'export const VERSION = 1;\n', 'utf8');
            commitAll(repo, 'init');
            const wtA = createWorktree(repo, { name: 'conflict-a' });
            const wtB = createWorktree(repo, { name: 'conflict-b' });
            fs.writeFileSync(path.join(wtA.path, 'shared.mjs'), 'export const VERSION = 2;\n', 'utf8');
            fs.writeFileSync(path.join(wtB.path, 'shared.mjs'), 'export const VERSION = 3;\n', 'utf8');
            const mergeA = mergeWorktree(repo, wtA.id, { cleanup: true });
            const mergeB = mergeWorktree(repo, wtB.id, { cleanup: true });
            const parentFile = fs.readFileSync(path.join(repo, 'shared.mjs'), 'utf8');
            const passed = mergeA.merged && !mergeB.merged && parentFile === 'export const VERSION = 2;\n';
            results.push({
                id: 'worktree-conflict-detection-and-rollback',
                category: 'parallel-worktree',
                passed,
                elapsedMs: Date.now() - start,
                detail: passed
                    ? 'Conflicting parallel worktree merge was rejected cleanly while keeping parent branch intact.'
                    : `Unexpected merge state: A=${mergeA.merged}, B=${mergeB.merged}, parent=${JSON.stringify(parentFile)}`
            });
        }
    }
    finally {
        try {
            fs.rmSync(root, { recursive: true, force: true });
        }
        catch { /* ignore */ }
    }
    const passedTasks = results.filter((r) => r.passed).length;
    return {
        timestamp: new Date().toISOString(),
        totalTasks: results.length,
        passedTasks,
        passRate: results.length > 0 ? passedTasks / results.length : 0,
        totalElapsedMs: Date.now() - suiteStart,
        results
    };
}
export function formatEvalScorecard(scorecard) {
    const pct = (scorecard.passRate * 100).toFixed(1);
    const lines = [
        `Causyne Coding Eval Scorecard — ${scorecard.passedTasks}/${scorecard.totalTasks} (${pct}%) in ${scorecard.totalElapsedMs}ms`,
        ''
    ];
    for (const r of scorecard.results) {
        const icon = r.passed ? '✓' : '✗';
        const tokenParts = [];
        if (typeof r.promptTokens === 'number' && r.promptTokens > 0)
            tokenParts.push(`in:${r.promptTokens}`);
        if (typeof r.cachedTokens === 'number' && r.cachedTokens > 0)
            tokenParts.push(`cached:${r.cachedTokens}`);
        if (typeof r.completionTokens === 'number' && r.completionTokens > 0)
            tokenParts.push(`out:${r.completionTokens}`);
        const tokSuffix = tokenParts.length > 0 ? ` [${tokenParts.join(' ')}]` : '';
        lines.push(`  ${icon} [${r.category}] ${r.id} (${r.elapsedMs}ms)${tokSuffix} — ${r.detail}`);
    }
    return lines.join('\n');
}
/**
 * Creates a live-model `ExternalEvalSolver` backed by `runHeadlessTask()` so
 * `causyne eval --live` runs real provider inference against isolated Git eval repos.
 */
export function createLiveEvalSolver(options = {}) {
    return async ({ repoDir, prompt }) => {
        const { runHeadlessTask } = await import('../headlessCli.js');
        const res = await runHeadlessTask(prompt, {
            outputFormat: 'json',
            workspaceRoot: repoDir,
            permissionMode: 'workspace-write',
            provider: options.provider,
            model: options.model,
            maxTurns: options.maxTurns ?? 15,
            timeoutMs: options.timeoutMs ?? 120_000
        });
        return {
            ...(typeof res.usage?.inputTokens === 'number' ? { promptTokens: res.usage.inputTokens } : {}),
            ...(typeof res.usage?.cachedTokens === 'number' ? { cachedTokens: res.usage.cachedTokens } : {}),
            ...(typeof res.usage?.outputTokens === 'number' ? { completionTokens: res.usage.outputTokens } : {})
        };
    };
}
