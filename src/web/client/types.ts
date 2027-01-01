import type { HostDesktopCapabilities } from './osShortcuts.js';

export type PermissionPresetId = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface PermissionPresetItem {
  readonly id: PermissionPresetId;
  readonly label: string;
  readonly description: string;
  readonly autonomyMode: 'A' | 'B' | 'C';
  readonly readOnly: boolean;
  readonly requiresRiskConfirmation: boolean;
}

export interface ArtifactVersion {
  version: number;
  content: string;
  at: number;
}

export interface SessionSummary {
  id: string;
  title?: string;
  createdAt?: number;
  updatedAt?: number;
  messageCount?: number;
  running?: boolean;
  awaitingClient?: boolean;
}

export interface SessionWorkspaceSnapshot {
  studioOpen: boolean;
  studioTab: string;
  canvasPath: string;
  canvasContent: string;
  canvasPreviewMode: boolean;
  canvasStatus: string;
  canvasDirty: boolean;
  diffScope: 'session' | 'workspace';
  diffStaged: boolean;
  attachments: string[];
  draftPrompt: string;
  usageTokens: number;
  browserEngine: 'agent' | 'frame';
  browserMode: 'empty' | 'url' | 'srcdoc';
  browserUrl: string;
  browserSrcdoc: string;
  browserFrameStrictSandbox?: boolean;
  cliConsoleText: string;
  cliStatusText: string;
}

export interface ModelItemValue {
  type?: string;
  action?: string;
  isToggle?: boolean;
  peerKey?: string;
  providerId?: string;
  modelId?: string;
  providerLabel?: string;
  envVar?: string;
  setupInstruction?: string;
  installed?: boolean;
  isCurrent?: boolean;
  isConfigured?: boolean;
}

export interface ModelPickerItem {
  id?: string;
  label?: string;
  category?: string;
  description?: string;
  value?: ModelItemValue;
}

export interface ModelsResponse {
  activeProvider?: string;
  activeModel?: string;
  initialTab?: 'acp' | 'byok' | 'free';
  tabs?: Record<string, ModelPickerItem[]>;
}

export interface CliCommandEntry {
  name: string;
  aliases?: string[];
  usage?: string;
  description?: string;
}

export interface WorkspaceEntry {
  path: string;
  name: string;
  type: 'dir' | 'file';
  size?: number;
  mtimeMs?: number;
  hidden?: boolean;
}

export interface MentionEntry {
  name?: string;
  path?: string;
  description?: string;
}

export interface BrowserTabInfo {
  tabId: string;
  title?: string;
  url?: string;
  active?: boolean;
}

export interface BrowserAgentActivityState {
  active?: boolean;
  tool?: string;
  detail?: string;
}

export interface LiveBrowserFramePayload {
  type?: string;
  active?: boolean;
  visible?: boolean;
  engine?: string | null;
  enginePreference?: string;
  enginesAvailable?: { camoufox?: boolean; chromium?: boolean };
  streamMode?: string;
  fps?: number;
  controlOwner?: string;
  width?: number;
  height?: number;
  url?: string;
  imageBase64?: string;
  mimeType?: string;
  tabs?: BrowserTabInfo[];
  agentActivity?: BrowserAgentActivityState;
  agentCursor?: { x: number; y: number; kind: string; label?: string } | null;
  snapshot?: string;
  refsCount?: number;
  syncedUrl?: string;
  importedUrls?: string[];
  importedCookies?: number;
  error?: string;
}

export type FeedbackRating = 'up' | 'down' | null;

export interface RestoredStep {
  tool?: string;
  target?: string;
  status?: string;
  output?: string;
}

export interface RestoredArtifact {
  path: string;
  operation?: 'Creating' | 'Editing' | 'Removing' | 'Moving';
  status?: 'done' | 'failed';
  existsOnDisk?: boolean;
  lines?: number;
}

export interface RestoredBlock {
  kind: 'reasoning' | 'steps' | 'artifacts' | 'text';
  content?: string;
  steps?: RestoredStep[];
  artifacts?: RestoredArtifact[];
}

export interface RestoredMessage {
  role: 'user' | 'assistant';
  content?: string;
  reasoning?: string;
  steps?: RestoredStep[];
  blocks?: RestoredBlock[];
  displayIndex?: number;
  sourceMessageIndex?: number;
  userSourceMessageIndex?: number;
  feedback?: 'up' | 'down';
}

export interface DecisionOption {
  id?: string;
  label?: string;
  description?: string;
  recommended?: boolean;
}

export interface DecisionQuestionPayload {
  id?: string;
  header?: string;
  question?: string;
  reason?: string;
  multiSelect?: boolean;
  allowCustom?: boolean;
  options?: DecisionOption[];
}

export interface DecisionRequestPayload {
  id?: string;
  kind?: string;
  header?: string;
  question?: string;
  reason?: string;
  multiSelect?: boolean;
  allowCustom?: boolean;
  options?: DecisionOption[];
  questions?: DecisionQuestionPayload[];
}

export interface DecisionResultPayload {
  requestId?: string;
  optionId?: string | null;
  selectedOptionIds?: string[];
  label?: string;
  custom?: boolean;
  skipped?: boolean;
}

export interface PlanItemPayload {
  status?: string;
  text?: string;
  step?: string;
}

export interface StreamEventPayload {
  type?: string;
  sessionId?: string;
  streamId?: string | number;
  title?: string;
  delta?: string;
  content?: string;
  streaming?: boolean;
  elapsedMs?: number;
  displayIndex?: number;
  sourceMessageIndex?: number;
  userSourceMessageIndex?: number;
  plan?: PlanItemPayload[];
  explanation?: string;
  message?: string;
  activity?: string;
  tool?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  success?: boolean;
  error?: string;
  summary?: string;
  output?: string;
  result?: Record<string, unknown>;
  id?: string;
  path?: string;
  code?: string;
  codeScope?: 'full' | 'patch';
  fileLineCount?: number;
  phase?: string;
  operation?: string;
  surfaceId?: string;
  rootId?: string;
  components?: unknown[];
  dataModel?: Record<string, unknown>;
  value?: unknown;
  request?: DecisionRequestPayload;
  answer?: DecisionResultPayload | null;
  totalTokens?: number;
  sessionTokens?: number;
  promptTokens?: number;
  resumable?: boolean;
  nativeStep?: boolean;
  nativeFailed?: boolean;
  actionName?: string;
  detail?: string;
}

export interface TurnMessageMeta {
  sessionId?: string | null;
  displayIndex?: number | null;
  sourceMessageIndex?: number | null;
  userSourceMessageIndex?: number | null;
  feedback?: FeedbackRating;
}

export interface UserTurnHandle {
  setMeta(meta: { sessionId?: string | null; sourceMessageIndex?: number | null }): void;
}

export interface RewindRequestOptions {
  beforeMessageIndex?: number;
  upToMessageIndex?: number;
  scope?: 'conversation' | 'both';
}

export interface RewindPreviewPayload {
  ok?: boolean;
  sessionId: string;
  keepCount: number;
  removedCount: number;
  removedTurns: number;
  rewoundPrompt: string | null;
  checkpointTaskIds: string[];
  filePreview: Array<{ path: string; action: string }>;
}

export interface CheckpointSummaryItem {
  taskId: string;
  ts: number;
  prompt: string | null;
  fileCount: number;
  files: string[];
  hasHistory: boolean;
  sessionId: string | null;
}

export interface CheckpointRedoItem {
  targetTaskId: string;
  undoTaskId: string;
  ts: number;
  prompt: string | null;
  fileCount: number;
  files: string[];
  hasHistory: boolean;
  sessionId: string | null;
}

export interface CheckpointStatePayload {
  ok?: boolean;
  canUndo: boolean;
  canRedo: boolean;
  running?: boolean;
  undoable: CheckpointSummaryItem[];
  redoable: CheckpointRedoItem[];
}

export interface AssistantTurnHandle {
  setActivity(active: boolean, label: string): void;
  setMessageMeta(meta: TurnMessageMeta): void;
  appendText(delta: string): void;
  setText(full: string, streaming: boolean, streamId?: string | number | null): void;
  updateReasoning(ev: StreamEventPayload): void;
  renderRestoredBlocks(blocks: RestoredBlock[]): void;
  updatePlan(ev: StreamEventPayload): void;
  addStepStart(ev: StreamEventPayload): void;
  addStepEnd(ev: StreamEventPayload, failed: boolean): void;
  addNativeStep(ev: StreamEventPayload, failed: boolean): void;
  upsertCodeProgress(ev: StreamEventPayload): void;
  upsertUiSurface?(ev: StreamEventPayload): void;
  updateUiSurfaceData?(surfaceId: string, path: string, value: unknown): void;
  deleteUiSurface?(surfaceId: string): void;
  addApproval(ev: StreamEventPayload): void;
  addDecision(reqObj: DecisionRequestPayload): void;
  resolveDecisionCard?(requestId: string, answer: DecisionResultPayload | null): void;
  addNotice(msg: string): void;
  addError(msg: string, retryText?: string, code?: string, resumable?: boolean): void;
  addInterrupted(msg: string, retryText?: string, resumable?: boolean): void;
  finish(): void;
}

export interface WorkspaceFileHrefInfo {
  fullPath: string;
  relPath: string | null;
  display: string;
  lineBadge: string;
}

export interface AvailableShellPayload {
  id: string;
  label: string;
  path: string;
  isDefault: boolean;
}

export interface TerminalSessionPayload {
  id: string;
  name: string;
  shell: string;
  shellLabel: string;
  cwd: string;
  origin: 'user' | 'agent';
  control: 'user' | 'agent';
  transport: 'pty' | 'pipe';
  status: 'running' | 'exited';
  exitCode: number | null;
  cols: number;
  rows: number;
  createdAt: number;
  lastActivityAt: number;
  scrollbackBytes: number;
}

export interface InlineCommentRef {
  id: string;
  kind: 'code' | 'text' | 'diff' | 'element';
  path: string;
  startLine?: number | undefined;
  endLine?: number | undefined;
  snippet: string;
  comment?: string | undefined;
  selector?: string | undefined;
  tag?: string | undefined;
  styles?: Record<string, string> | undefined;
}

export interface AppState {
  sessionId: string | null;
  sessions: SessionSummary[];
  models: ModelsResponse | null;
  modelTab: 'acp' | 'byok' | 'free' | null;
  modelQuery: string;
  modelExpandedPeers: Set<string>;
  modelSelectedIndex: number;
  modelRefreshing: boolean;
  modelLiveHydrated: boolean;
  modelNotice: string;
  activeProvider: string;
  activeModel: string;
  permissionPreset: PermissionPresetId;
  defaultPermissionPreset: PermissionPresetId;
  workspaceRoot: string;
  previewBaseUrl: string;
  hostPlatform: string;
  desktopCapabilities: HostDesktopCapabilities | null;
  fileClipboard: { path: string; mode: 'cut' | 'copy'; isDir: boolean } | null;
  lastScrollTop: number;
  attachments: string[];
  inlineComments: InlineCommentRef[];
  docPreviewDevice: 'desktop' | 'tablet' | 'mobile';
  docPreviewRotated: boolean;
  docInspectActive: boolean;
  currentDir: string;
  parentDir: string;
  studioTab: string;
  studioOpenTabs: string[];
  studioSplit: boolean;
  studioSecondaryTab: string;
  studioSplitRatio: number;
  studioExpanded: boolean;
  studioWidth: number;
  activeResponsePanelTurnId: string | null;
  terminalSessions: TerminalSessionPayload[];
  activeTerminalId: string | null;
  availableShells: AvailableShellPayload[];
  canvasPreviewMode: boolean;
  canvasDirty: boolean;
  artifactVersions: Map<string, ArtifactVersion[]>;
  sessionWorkspaces: Map<string, SessionWorkspaceSnapshot>;
  sessionSwitchSeq: number;
  usageTokens: number;
  diffScope: 'session' | 'workspace';
  browserEngine: 'agent' | 'frame';
  browserMode: 'empty' | 'url' | 'srcdoc';
  browserUrl: string;
  browserSrcdoc: string;
  browserViewport: string;
  browserFrameStrictSandbox: boolean;
  liveBrowserActive: boolean;
  liveBrowserVisible: boolean;
  liveBrowserRuntime: string | null;
  liveBrowserPref: string;
  liveStreamMode: string;
  liveStreamAbort: AbortController | null;
  liveStreamConnected: boolean;
  liveFps: number;
  pointerDragging: boolean;
  liveBrowserWidth: number;
  liveBrowserHeight: number;
  controlOwner: 'human' | 'agent';
  cliCommands: CliCommandEntry[];
  mentionMode: 'file' | 'command';
  mentionItems: MentionEntry[];
  mentionIndex: number;
  mentionStart: number;
  diffStaged: boolean;
  isComposing: boolean;
  stickToBottom: boolean;
  activeController: AbortController | null;
  activeTurn: AssistantTurnHandle | null;
  activePrompt: string;
  gameStatus: Record<string, unknown> | null;
  gameLaunching: boolean;
}
