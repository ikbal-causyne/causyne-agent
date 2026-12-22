import type http from 'node:http';
import type { ApprovalScope } from '../../approvalGrants.js';
import type { SkybridgeEventBus } from './eventBus.js';
import type { IdempotencyLedger } from './idempotencyLedger.js';
import type { WorkspaceRegistry } from './workspaceRegistry.js';

export interface SkybridgeDecisionAnswer {
  optionId?: string | null | undefined;
  selectedOptionIds?: string[] | undefined;
  label: string;
  custom?: boolean | undefined;
  skipped?: boolean | undefined;
  answers?: Array<{
    questionId: string;
    question: string;
    optionId: string | null;
    selectedOptionIds: string[];
    label: string;
    custom: boolean;
    skipped: boolean;
  }> | undefined;
}

export interface SkybridgeLoopLike {
  run(): Promise<void>;
  abort?(): void;
  injectSteering?(message: string): boolean;
  resolveApproval?(toolCallId: string, approved: boolean): void;
  resolveDecision?(requestId: string, answer: SkybridgeDecisionAnswer | null): void;
  grantAlways?(toolName: string): void;
}

export type SkybridgeLoopFactory = (
  sink: { readyState: number; send(raw: string): void },
  taskId: string,
  prompt: string,
  options: {
    workspaceRoot: string;
    mode: string;
    permissionPreset?: string | undefined;
    sessionId?: string | undefined;
    provider?: string | undefined;
    model?: string | undefined;
    approvalScope?: ApprovalScope | undefined;
  }
) => SkybridgeLoopLike;

export interface SkybridgeEntitlementClientLike {
  status(): Promise<any>;
  checkout(plan: string): Promise<any>;
  recover(recoveryCode: string): Promise<any>;
  portal(): Promise<any>;
}

export interface StartSkybridgeOptions {
  onEvent?: ((event: import('./eventBus.js').SkybridgeEventEnvelope) => void) | undefined;
  workspaceRoot?: string | undefined;
  allowedWorkspaces?: readonly string[] | undefined;
  idempotencyLedgerPath?: string | null | undefined;
  port?: number | undefined;
  token?: string | undefined;
  allowedOrigins?: readonly string[] | undefined;
  loopFactory?: SkybridgeLoopFactory | undefined;
  entitlementClient?: SkybridgeEntitlementClientLike | undefined;
  windowBound?: boolean | undefined;
  startupGraceMs?: number | undefined;
  closeGraceMs?: number | undefined;
  onAutoShutdown?: ((reason: string) => void | Promise<void>) | undefined;
}

export interface SkybridgeHandle {
  url: string;
  origin: string;
  port: number;
  token: string;
  workspaceRoot: string;
  previewBaseUrl: string;
  close(): Promise<void>;
}

export interface SessionFileEvidence {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  bytesWritten?: number | undefined;
  additions: number;
  deletions: number;
  hunks: Array<{ header: string; lines: string[] }>;
}

export interface SessionDisplayStep {
  tool: string;
  target: string;
  status: 'done' | 'failed';
  output?: string | undefined;
}

export interface SessionDisplayArtifact {
  path: string;
  operation: 'Creating' | 'Editing' | 'Removing' | 'Moving';
  status: 'done' | 'failed';
  existsOnDisk: boolean;
  lines?: number | undefined;
}

export type SessionDisplayBlock =
  | { kind: 'reasoning'; content: string }
  | { kind: 'steps'; steps: SessionDisplayStep[] }
  | { kind: 'artifacts'; artifacts: SessionDisplayArtifact[] }
  | { kind: 'text'; content: string };

export interface SessionDisplayMessage {
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string | undefined;
  steps?: SessionDisplayStep[] | undefined;
  blocks?: SessionDisplayBlock[] | undefined;
  displayIndex?: number | undefined;
  sourceMessageIndex?: number | undefined;
  feedback?: 'up' | 'down' | undefined;
}

export interface BufferedRunFrame {
  readonly seq: number;
  readonly raw: string;
  readonly bytes: number;
}

export interface PendingApprovalSnapshot {
  readonly toolCallId: string;
  readonly sessionId: string | null;
  readonly tool: string;
  readonly args?: Record<string, unknown> | undefined;
  readonly detail?: string | undefined;
  readonly risk?: string | undefined;
  readonly createdAt: number;
}

export interface SettledApprovalRecord {
  readonly toolCallId: string;
  readonly approved: boolean;
  readonly remembered: boolean;
  readonly tool: string;
  readonly actorDeviceId: string;
  readonly settledAt: number;
}

export interface PendingDecisionSnapshot {
  readonly requestId: string;
  readonly sessionId: string | null;
  readonly title?: string | undefined;
  readonly prompt?: string | undefined;
  readonly payload: Record<string, unknown>;
  readonly createdAt: number;
}

export interface SettledDecisionRecord {
  readonly requestId: string;
  readonly label: string;
  readonly skipped: boolean;
  readonly actorDeviceId: string;
  readonly settledAt: number;
}

export interface SessionActiveRun {
  key: string;
  sessionId: string | null;
  taskId: string;
  prompt: string;
  startedAt: number;
  status: 'running' | 'awaiting_client' | 'completed' | 'stopped' | 'errored';
  userStopped: boolean;
  loop: SkybridgeLoopLike;
  nextSeq: number;
  oldestBufferedSeq: number;
  frames: BufferedRunFrame[];
  bufferedBytes: number;
  pendingApprovals: Map<string, PendingApprovalSnapshot>;
  settledApprovals: Map<string, SettledApprovalRecord>;
  pendingDecisions: Map<string, PendingDecisionSnapshot>;
  settledDecisions: Map<string, SettledDecisionRecord>;
  subscribers: Set<(frame: BufferedRunFrame) => void>;
  doneSubscribers: Set<() => void>;
}

export interface BrowserAgentActivity {
  active: boolean;
  tool: string;
  detail: string;
  updatedAt: number;
}

export interface SkybridgeContext {
  readonly workspaceRoot: string;
  readonly workspaceRegistry: WorkspaceRegistry;
  readonly version: string;
  readonly token: string;
  readonly previewBaseUrl: string;
  readonly hasCustomFactory: boolean;
  readonly entitlementClient?: SkybridgeEntitlementClientLike | undefined;
  readonly loopFactory: SkybridgeLoopFactory;
  readonly eventBus: SkybridgeEventBus;
  readonly idempotencyLedger: IdempotencyLedger;
  getSessionApprovalScope(sessionId?: string | null): ApprovalScope;
  clearSessionApprovalScope(sessionId: string): number;
  readonly activeRuns: Map<string, SessionActiveRun>;
  readonly recentSettledApprovals: Map<string, SettledApprovalRecord>;
  readonly recentSettledDecisions: Map<string, SettledDecisionRecord>;
  readonly sessionTouchedFilesMap: Map<string, Set<string>>;
  readonly browserStreamClients: Set<(payload: Record<string, unknown>) => void>;
  getBoundPort(): number;
  nextTaskId(): string;
  findActiveRun(sessionId?: string | null): SessionActiveRun | null;
  pushRunFrame(run: SessionActiveRun, raw: string): BufferedRunFrame;
  attachRunStream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    run: SessionActiveRun,
    replayBuffered: boolean,
    afterSeq?: number
  ): void;
  recordSessionTouchedFile(sessionId: string | null | undefined, rawPath: unknown): void;
  getBrowserControlOwner(): 'human' | 'agent';
  setBrowserControlOwner(owner: 'human' | 'agent'): void;
  getBrowserAgentActivity(): BrowserAgentActivity;
  setBrowserAgentActivity(activity: BrowserAgentActivity): void;
  broadcastBrowserNotice(payload: Record<string, unknown>): void;
  readonly windowBound: boolean;
  registerGuiClient(clientId: string): () => void;
  markGuiClientClosing(clientId: string): void;
  getGuiClientCount(): number;
  requestShutdown(reason: string): void;
}
