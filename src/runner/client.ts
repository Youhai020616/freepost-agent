import { redactSecret } from "../api.js";

export type RunnerTaskKind =
  | "PUBLISH"
  | "LOGIN_SESSION"
  | "HEALTH_CHECK"
  | "WARMUP"
  | "DELETE_PROFILE"
  | "FETCH_COMMENTS"
  | "REPLY_COMMENT";

export interface ClaimedRunnerTask {
  id: string;
  kind: RunnerTaskKind;
  platform: string;
  profileRef: string;
  socialAccountId: string | null;
  loginSessionId: string | null;
  payload: Record<string, unknown>;
  leaseExpiresAt: string;
  deadlineAt: string;
}

export interface RunnerCommandDto {
  id: string;
  action: string;
  payload: Record<string, unknown>;
}

export interface RunnerHeartbeatResult {
  runnerNodeId: string;
  name: string;
  lastHeartbeatAt: string;
  online: boolean;
  serverTime: string;
}

export interface RunnerSyncResult {
  cancelled: boolean;
  leaseExpiresAt: string | null;
  commands: RunnerCommandDto[];
}

export interface RunnerCompletePayload {
  outcome: "SUCCEEDED" | "FAILED" | "UNKNOWN" | "CANCELLED";
  postId?: string | null;
  url?: string | null;
  error?: string | null;
  errorCode?: string | null;
  retryable?: boolean;
  accountStatus?: "NEEDS_LOGIN" | "RESTRICTED" | null;
  warnings?: string[];
  healthOutcome?: "valid" | "expired" | "unavailable";
  identity?: Record<string, unknown> | null;
  pagesVisited?: number;
  durationSeconds?: number;
  riskSignal?: boolean;
  snapshot?: Record<string, unknown>;
  commentResults?: Array<Record<string, unknown>>;
}

export class RunnerAuthError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "RunnerAuthError";
    this.status = status;
  }
}

export class RunnerHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "RunnerHttpError";
    this.status = status;
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MEDIA_TIMEOUT_MS = 180_000;

export class LocalRunnerClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: { appUrl: string; token: string; fetchImpl?: typeof globalThis.fetch }) {
    this.baseUrl = options.appUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private async requestJson<T>(
    path: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
    const combined = signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, deadline])
      : signal ?? deadline;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: combined,
      });
    } catch (error) {
      const msg = error instanceof Error ? redactSecret(error.message, this.token) : "Network error";
      throw new Error(`Could not reach Freepost (${path}): ${msg}`);
    }

    const parsed = (await response.json().catch(() => null)) as
      | { data?: T; error?: { message?: string } }
      | null;
    if (response.status === 401 || response.status === 403) {
      const msg = parsed?.error?.message
        ? redactSecret(parsed.error.message, this.token)
        : "This local runner token was rejected or revoked.";
      throw new RunnerAuthError(response.status, msg);
    }
    if (!response.ok) {
      const msg = parsed?.error?.message
        ? redactSecret(parsed.error.message, this.token)
        : `Freepost returned HTTP ${response.status} for ${path}`;
      throw new RunnerHttpError(response.status, msg);
    }
    if (!parsed || !("data" in parsed)) {
      throw new Error(`Freepost returned an invalid response for ${path}`);
    }
    return parsed.data as T;
  }

  heartbeat(
    info: {
      platformOs?: string | null;
      arch?: string | null;
      hostname?: string | null;
      runnerVersion?: string | null;
      publisherVersion?: string | null;
    },
    signal?: AbortSignal,
  ): Promise<RunnerHeartbeatResult> {
    return this.requestJson<RunnerHeartbeatResult>("/api/runner/heartbeat", info, signal);
  }

  async poll(signal?: AbortSignal): Promise<ClaimedRunnerTask | null> {
    const result = await this.requestJson<{ task: ClaimedRunnerTask | null }>("/api/runner/poll", undefined, signal);
    return result.task ?? null;
  }

  syncTask(
    taskId: string,
    body: { ackCommandIds?: string[]; snapshot?: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<RunnerSyncResult> {
    return this.requestJson<RunnerSyncResult>(
      `/api/runner/tasks/${encodeURIComponent(taskId)}/sync`,
      body,
      signal,
    );
  }

  async downloadTaskMedia(
    taskId: string,
    mediaId: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; contentType: string }> {
    const deadline = AbortSignal.timeout(MEDIA_TIMEOUT_MS);
    const combined = signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, deadline])
      : signal ?? deadline;
    const path = `/api/runner/tasks/${encodeURIComponent(taskId)}/media/${encodeURIComponent(mediaId)}`;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${this.token}` },
        redirect: "error",
        signal: combined,
      });
    } catch (error) {
      const msg = error instanceof Error ? redactSecret(error.message, this.token) : "Network error";
      throw new Error(`Could not download task media ${mediaId}: ${msg}`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new RunnerAuthError(response.status, "This local runner token was rejected or revoked.");
    }
    if (!response.ok) {
      throw new RunnerHttpError(response.status, `Media download failed (HTTP ${response.status})`);
    }
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
    const buffer = new Uint8Array(await response.arrayBuffer());
    return { bytes: buffer, contentType };
  }

  completeTask(
    taskId: string,
    body: RunnerCompletePayload,
    signal?: AbortSignal,
  ): Promise<{ id: string; status: string }> {
    return this.requestJson<{ id: string; status: string }>(
      `/api/runner/tasks/${encodeURIComponent(taskId)}/complete`,
      body as unknown as Record<string, unknown>,
      signal,
    );
  }
}
