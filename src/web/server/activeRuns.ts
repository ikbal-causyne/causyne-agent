import type http from 'node:http';
import { AgentLoop } from '../../agentLoop.js';
import type { ApprovalScope } from '../../approvalGrants.js';
import type { McpServer } from '../../acp/protocol.js';
import { CAUSYNE_BROWSER_MCP_NAME } from '../skybridgeBrowserMcp.js';
import type { SkybridgeEventBus } from './eventBus.js';
import { createBoundedStreamWriter } from './streamBackpressure.js';
import type {
  BufferedRunFrame,
  SessionActiveRun,
  SkybridgeDecisionAnswer,
  SkybridgeLoopFactory
} from './types.js';

export const MAX_RUN_BUFFERED_FRAMES = 2400;
export const MAX_RUN_BUFFERED_BYTES = 2 * 1024 * 1024;
const STREAM_HEARTBEAT_MS = 15_000;

export function createDefaultLoopFactory(
  getSessionApprovalScope: (sessionId?: string | null) => ApprovalScope,
  getBoundPort: () => number,
  token: string
): SkybridgeLoopFactory {
  const buildSharedBrowserPeerMcp = (): McpServer[] => {
    const port = getBoundPort();
    if (!port) return [];
    return [{
      type: 'http',
      name: CAUSYNE_BROWSER_MCP_NAME,
      url: `http://127.0.0.1:${port}/api/mcp/browser`,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }]
    }];
  };

  return (sink, taskId, prompt, opts) => {
    // Each conversation receives its own isolated ApprovalScope (never shared across sessions or forks).
    const sessionScope = opts.approvalScope ?? getSessionApprovalScope(opts.sessionId);
    const loopOptions: {
      workspaceRoot: string;
      memorySessionId?: string | null;
      provider?: string;
      model?: string;
      approvalScope?: ApprovalScope;
      peerMcpServers?: McpServer[];
    } = {
      workspaceRoot: opts.workspaceRoot,
      approvalScope: sessionScope,
      peerMcpServers: buildSharedBrowserPeerMcp()
    };
    if (opts.sessionId) loopOptions.memorySessionId = opts.sessionId;
    if (opts.provider) loopOptions.provider = opts.provider;
    if (opts.model) loopOptions.model = opts.model;

    const loop = new AgentLoop(sink, taskId, prompt, loopOptions);
    if (typeof opts.permissionPreset === 'string' && opts.permissionPreset) {
      try {
        loop.setPermissionPreset(opts.permissionPreset);
      } catch {
        // Fallback to mode normalization below.
      }
    } else if (opts.mode === 'A' || opts.mode === 'B' || opts.mode === 'C') {
      try {
        loop.setAutonomyMode(opts.mode);
      } catch {
        // Fallback when custom mode normalization differs.
      }
    }

    const pendingDecisions = new Map<string, (answer: SkybridgeDecisionAnswer | null) => void>();
    loop.waitForDecision = (request: any) => {
      const reqId = typeof request?.id === 'string' && request.id ? request.id : `dec_${Date.now()}`;
      return new Promise<SkybridgeDecisionAnswer | null>((resolve) => {
        pendingDecisions.set(reqId, resolve);
      });
    };

    return {
      run: () => loop.run(),
      abort: () => {
        for (const [, resolve] of pendingDecisions) {
          try { resolve(null); } catch { /* ignore */ }
        }
        pendingDecisions.clear();
        loop.abort();
      },
      injectSteering: (message: string) => loop.injectSteering(message),
      resolveApproval: (toolCallId: string, approved: boolean) => {
        const resolver = loop.pendingApprovals.get(toolCallId);
        if (resolver) resolver(approved);
      },
      resolveDecision: (requestId: string, answer: SkybridgeDecisionAnswer | null) => {
        const resolver = pendingDecisions.get(requestId);
        if (resolver) {
          pendingDecisions.delete(requestId);
          resolver(answer);
        }
      },
      grantAlways: (toolName: string) => {
        sessionScope.grantAlways(toolName);
      }
    };
  };
}

export function createRunFramePusher(
  eventBus?: SkybridgeEventBus,
  limits?: { maxFrames?: number; maxBytes?: number }
): (run: SessionActiveRun, raw: string) => BufferedRunFrame {
  const maxFrames = Math.max(4, limits?.maxFrames ?? MAX_RUN_BUFFERED_FRAMES);
  const maxBytes = Math.max(4096, limits?.maxBytes ?? MAX_RUN_BUFFERED_BYTES);

  return (run: SessionActiveRun, raw: string): BufferedRunFrame => {
    const seq = run.nextSeq++;
    const clean = raw.replace(/\r?\n/g, ' ');
    let parsedObj: Record<string, unknown> | null = null;
    let liveFrame = clean;
    let bufferedRaw = clean;

    try {
      const parsed = JSON.parse(clean) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsedObj = { ...(parsed as Record<string, unknown>), seq };
        liveFrame = JSON.stringify(parsedObj);
        bufferedRaw = liveFrame;

        if (liveFrame.length > 24_000 && parsedObj.type === 'code_progress') {
          const lean: Record<string, unknown> = { ...parsedObj };
          if (typeof lean.code === 'string' && lean.code.length > 4000) {
            lean.code = lean.code.slice(-4000);
            lean.codeTruncated = true;
          }
          delete lean.before;
          bufferedRaw = JSON.stringify(lean);
        }
      }
    } catch {
      // Non-JSON raw frame passed through untouched.
    }

    const frameBytes = Buffer.byteLength(bufferedRaw, 'utf8');
    const bufferedEntry: BufferedRunFrame = { seq, raw: bufferedRaw, bytes: frameBytes };

    // Bounded oldest-evicting ring buffer so live tail frames are never silently dropped.
    while (
      run.frames.length > 0
      && (run.frames.length >= maxFrames || run.bufferedBytes + frameBytes > maxBytes)
    ) {
      const evicted = run.frames.shift();
      if (evicted) {
        run.bufferedBytes = Math.max(0, run.bufferedBytes - evicted.bytes);
      }
    }
    if (frameBytes <= maxBytes) {
      run.frames.push(bufferedEntry);
      run.bufferedBytes += frameBytes;
      run.oldestBufferedSeq = run.frames[0]?.seq ?? seq;
    } else {
      run.oldestBufferedSeq = seq + 1;
    }

    const liveEntry: BufferedRunFrame = {
      seq,
      raw: liveFrame,
      bytes: Buffer.byteLength(liveFrame, 'utf8')
    };
    for (const send of [...run.subscribers]) {
      try {
        send(liveEntry);
      } catch {
        // Isolate subscriber write failures so detached runs continue uninterrupted.
      }
    }

    if (eventBus && parsedObj) {
      const sessionId = run.sessionId || run.key;
      const type = typeof parsedObj.type === 'string' ? parsedObj.type : '';
      eventBus.publish('session', sessionId, parsedObj);
      if (
        type === 'approval_request'
        || type === 'approval_resolved'
        || type === 'decision_request'
        || type === 'decision_resolved'
      ) {
        eventBus.publish('approval', sessionId, parsedObj);
      }
    }

    return liveEntry;
  };
}

export const pushRunFrame = createRunFramePusher();

export function attachRunStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  run: SessionActiveRun,
  replayBuffered: boolean,
  afterSeq?: number
): void {
  req.setTimeout(0);
  res.setTimeout(0);
  try { req.socket?.setKeepAlive(true, STREAM_HEARTBEAT_MS); } catch { /* ignore */ }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let detached = false;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  const detach = (): void => {
    if (detached) return;
    detached = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    run.subscribers.delete(onFrame);
    run.doneSubscribers.delete(finishResponse);
    writer.dispose();
  };

  const writer = createBoundedStreamWriter(res, {
    onStallDestroy: detach
  });

  const onFrame = (entry: BufferedRunFrame): void => {
    if (!writer.writeLine(entry.raw)) {
      detach();
    }
  };

  const finishResponse = (): void => {
    detach();
    if (!res.writableEnded && !res.destroyed) res.end();
  };

  // Disconnecting a tab only unsubscribes this HTTP response; POST /api/stop cancels the run.
  res.on('close', detach);
  req.on('close', detach);

  if (replayBuffered) {
    if (
      typeof afterSeq === 'number'
      && run.oldestBufferedSeq > 0
      && afterSeq < run.oldestBufferedSeq - 1
    ) {
      writer.writeLine(JSON.stringify({
        type: 'stream_gap',
        sessionId: run.sessionId,
        requestedAfterSeq: afterSeq,
        oldestAvailableSeq: run.oldestBufferedSeq,
        latestSeq: run.nextSeq - 1,
        pendingApprovals: [...run.pendingApprovals.values()],
        pendingDecisions: [...run.pendingDecisions.values()]
      }));
    }
    for (const frame of run.frames) {
      if (typeof afterSeq === 'number' && frame.seq <= afterSeq) continue;
      if (!writer.writeLine(frame.raw)) {
        detach();
        return;
      }
    }
  }

  if (run.status === 'running' || run.status === 'awaiting_client') {
    run.subscribers.add(onFrame);
    run.doneSubscribers.add(finishResponse);
    heartbeatTimer = setInterval(() => {
      if (!writer.isAlive()) {
        detach();
        return;
      }
      if (!writer.writeLine(JSON.stringify({ type: 'heartbeat', latestSeq: run.nextSeq - 1, ts: Date.now() }))) {
        detach();
      }
    }, STREAM_HEARTBEAT_MS);
    heartbeatTimer.unref?.();
  } else {
    finishResponse();
  }
}
