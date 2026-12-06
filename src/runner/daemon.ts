import { arch, homedir, hostname, platform } from "node:os";

import { version } from "../../package.json";
import { redactSecret } from "../api.js";
import { LocalRunnerClient, RunnerAuthError } from "./client.js";
import { saveRunnerConfig, type RunnerConfig } from "./config.js";
import { hasFfprobe, type LocalWorkspacePolicy } from "./local-fs.js";
import { checkPublisherHealth, executeRunnerTask, publisherModeWarning } from "./publisher-bridge.js";

export interface RunnerDaemonOptions {
  config: RunnerConfig;
  pollMs?: number;
  heartbeatMs?: number;
  loginPollMs?: number;
  leaseRenewMs?: number;
  fetchImpl?: typeof globalThis.fetch;
  signal?: AbortSignal;
  log?: (line: string) => void;
  persistConfig?: boolean;
}

const DEFAULT_POLL_MS = 2_500;
const DEFAULT_HEARTBEAT_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function safeMessage(error: unknown, config: RunnerConfig): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecret(redactSecret(raw, config.token), config.publisherSecret);
}

export async function checkRunnerStatus(options: {
  config: RunnerConfig;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<{
  appUrl: string;
  publisherUrl: string;
  headed: boolean;
  cloud: {
    reachable: boolean;
    runnerNodeId?: string;
    name?: string;
    online?: boolean;
    lastHeartbeatAt?: string;
    error?: string;
  };
  publisher: {
    healthy: boolean;
    platforms?: number;
    localRunner?: boolean;
    error?: string;
  };
}> {
  const client = new LocalRunnerClient({
    appUrl: options.config.appUrl,
    token: options.config.token,
    fetchImpl: options.fetchImpl,
  });

  const [cloudResult, publisherResult] = await Promise.all([
    client
      .heartbeat({
        platformOs: platform(),
        arch: arch(),
        hostname: hostname().slice(0, 120),
        runnerVersion: version,
      })
      .then((hb) => ({
        reachable: true as const,
        runnerNodeId: hb.runnerNodeId,
        name: hb.name,
        online: hb.online,
        lastHeartbeatAt: hb.lastHeartbeatAt,
      }))
      .catch((error: unknown) => ({
        reachable: false as const,
        error: safeMessage(error, options.config),
      })),
    checkPublisherHealth(options.config.publisherUrl, options.fetchImpl),
  ]);

  return {
    appUrl: options.config.appUrl,
    publisherUrl: options.config.publisherUrl,
    headed: options.config.headed,
    cloud: cloudResult,
    publisher: publisherResult,
  };
}

export async function runLocalRunnerDaemon(options: RunnerDaemonOptions): Promise<void> {
  const { config } = options;
  const log = options.log ?? ((line: string) => console.error(line));
  const pollMs = Math.max(200, options.pollMs ?? DEFAULT_POLL_MS);
  const heartbeatMs = Math.max(1_000, options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);

  if (options.persistConfig !== false) {
    await saveRunnerConfig(config);
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const onSig = () => {
    log("[runner] shutting down cleanly…");
    controller.abort();
  };
  const registerSignals = !options.signal;
  if (registerSignals) {
    process.once("SIGINT", onSig);
    process.once("SIGTERM", onSig);
  }

  const client = new LocalRunnerClient({
    appUrl: config.appUrl,
    token: config.token,
    fetchImpl: options.fetchImpl,
  });

  const localWorkspaceEnabled = process.env.FREEPOST_LOCAL_WORKSPACE_DISABLED !== "1";
  const ffprobeAvailable = await hasFfprobe();
  const localPolicy: LocalWorkspacePolicy = {
    enabled: localWorkspaceEnabled,
    rootMode: "HOME",
    homeDir: homedir(),
    runnerDataDirs: [config.dataDir, config.mediaDir],
  };

  const sendHeartbeat = async () => {
    const hb = await client.heartbeat(
      {
        platformOs: platform(),
        arch: arch(),
        hostname: hostname().slice(0, 120),
        runnerVersion: version,
        capabilities: {
          localWorkspaceEnabled,
          rootMode: "HOME",
          hasFfprobe: ffprobeAvailable,
          watchEnabled: false,
        },
      },
      controller.signal,
    );
    return hb;
  };

  try {
    const pubHealth = await checkPublisherHealth(config.publisherUrl, options.fetchImpl);
    if (!pubHealth.healthy) {
      log(
        `[runner] warning: local publisher at ${config.publisherUrl} is not ready yet (${pubHealth.error ?? "unreachable"}). Start services/publisher locally to execute browser tasks.`,
      );
    } else {
      log(`[runner] local publisher ready at ${config.publisherUrl} (${pubHealth.platforms ?? 0} platforms)`);
      const modeWarning = publisherModeWarning(pubHealth);
      if (modeWarning) log(`[runner] warning: ${modeWarning}`);
    }

    const initialHb = await sendHeartbeat();
    log(
      `[runner] online as "${initialHb.name}" (${initialHb.runnerNodeId}) → ${config.appUrl} (mode=${config.headed ? "headed" : "headless"})`,
    );

    let lastHeartbeatAt = Date.now();
    let backoffMs = pollMs;

    while (!controller.signal.aborted) {
      try {
        if (Date.now() - lastHeartbeatAt >= heartbeatMs) {
          await sendHeartbeat();
          lastHeartbeatAt = Date.now();
        }

        const task = await client.poll(controller.signal);
        backoffMs = pollMs;

        if (!task) {
          await sleep(pollMs, controller.signal);
          continue;
        }

        try {
          await executeRunnerTask(task, {
            client,
            publisherUrl: config.publisherUrl,
            publisherSecret: config.publisherSecret,
            mediaDir: config.mediaDir,
            headed: config.headed,
            localPolicy,
            fetchImpl: options.fetchImpl,
            loginPollMs: options.loginPollMs,
            leaseRenewMs: options.leaseRenewMs,
            signal: controller.signal,
            log,
          });
          log(`[runner] finished ${task.kind} task=${task.id}`);
        } catch (taskError) {
          if (taskError instanceof RunnerAuthError) throw taskError;
          if (controller.signal.aborted) break;
          const message = safeMessage(taskError, config);
          log(`[runner] task=${task.id} (${task.kind}) errored: ${message}`);
          await client
            .completeTask(
              task.id,
              {
                outcome: task.kind === "PUBLISH" ? "UNKNOWN" : "FAILED",
                error: message,
              },
              controller.signal,
            )
            .catch(() => undefined);
        }
      } catch (loopError) {
        if (loopError instanceof RunnerAuthError) {
          log(`[runner] authentication rejected (${loopError.status}): ${safeMessage(loopError, config)}`);
          throw loopError;
        }
        if (controller.signal.aborted) break;
        log(`[runner] transient error: ${safeMessage(loopError, config)} — retrying in ${Math.round(backoffMs / 1000)}s`);
        await sleep(backoffMs, controller.signal);
        backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
      }
    }
  } finally {
    options.signal?.removeEventListener("abort", onExternalAbort);
    if (registerSignals) {
      process.removeListener("SIGINT", onSig);
      process.removeListener("SIGTERM", onSig);
    }
  }
}
