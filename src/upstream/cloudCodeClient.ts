import { GeminiInternalRequest, GeminiRequest, GeminiResponse } from '../protocol/gemini';
import { Config } from '../utils/config';
import { HttpError, readBody, request as httpRequest } from '../utils/http';
import { officialRequestId, sessionIdFor } from '../utils/ids';
import { Logger } from '../utils/logger';
import { parseSse } from '../utils/sse';
import { modelSpecificHeaders } from './constraints';
import { declaredToolNames, recoverLeakedCalls, recoverLeakedCallsIn } from './leakedCalls';
import { couldBeNotice, plainTextOf, retirementNotice } from './retirement';
import { bodyUserAgent, clientIdentity, currentUserAgent, currentVersion } from './userAgent';

/**
 * Where a generate call goes, in order.
 *
 * The production host is last on purpose. It meters this traffic far more
 * tightly than the other two: on accounts sitting at full quota it answers the
 * very first request of a session with `RESOURCE_EXHAUSTED`, and no amount of
 * pacing or account rotation gets around it because the limit is not the
 * account's. The sandbox host serves the same models and is what the quota
 * lookups in this extension have always used first — which is why the panel
 * could read 100% for every account while every generate call was refused.
 */
const BASE_URLS = [
  'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal',
  'https://daily-cloudcode-pa.googleapis.com/v1internal',
  'https://cloudcode-pa.googleapis.com/v1internal',
];

/** The host that meters the client rather than the account. */
const PRODUCTION_URL = BASE_URLS[BASE_URLS.length - 1];

/**
 * Waits before re-asking the same host after a transient refusal, in order.
 *
 * A 503 from the sandbox host is a moment's overload, not an outage: in the
 * logs it clears within seconds and the next request is served. Failing over
 * on the first one handed the request to the production host, which refuses
 * this client outright, and the sandbox host was then sidelined for minutes
 * over a blip — every request in that window was doomed before it started.
 */
let transientRetryDelaysMs: readonly number[] = [1000, 2000];

/**
 * Waits for a 503 that names the model — `No capacity available for model
 * … on the server`. That is the model's pool being full rather than the host
 * being unwell, and it comes and goes in bursts: a request refused now is
 * usually served a few seconds later. It gets a longer run of re-asks than a
 * generic 5xx, because failing over does nothing for it — every host draws
 * on the same pool — and Copilot Chat does not retry on its own, so the
 * user's only other option was a "Try again" button.
 */
let capacityRetryDelaysMs: readonly number[] = [1000, 2000, 4000, 8000];

/**
 * Most a single request spends re-asking, across every host it tries. Without
 * a cap, a capacity refusal on each of the three hosts in turn would hold the
 * user for the full schedule three times over.
 */
const RETRY_BUDGET_MS = 15_000;

/** Exposed for tests, which cannot afford the real waits. */
export function configureTransientRetries(
  delaysMs: readonly number[],
  capacityDelaysMs: readonly number[] = delaysMs,
): void {
  transientRetryDelaysMs = delaysMs;
  capacityRetryDelaysMs = capacityDelaysMs;
}

/** What is left of one request's retry budget, shared across its hosts. */
interface RetryBudget {
  remainingMs: number;
}

/** Project ids the upstream uses as placeholders; never sent as a header. */
const PLACEHOLDER_PROJECTS = new Set(['test-project', 'project-id']);

/** Antigravity tags requests so they draw from the Google One AI allowance. */
const CREDIT_TYPES = ['GOOGLE_ONE_AI'];

/**
 * Projects whose header the upstream has rejected, and when. Without this every
 * request pays for a doomed 403 round trip before retrying without the header.
 */
const rejectedProjects = new Map<string, number>();
const PROJECT_REJECTION_TTL_MS = 60 * 60 * 1000;

/**
 * Projects whose header verdict is still being discovered, keyed to the promise
 * that settles once it is known.
 *
 * The memo above is only written after a 403 comes back, so every request that
 * started before that answer arrived paid its own doomed round trip — and since
 * clients open several turns at once, the first salvo after every activation
 * spent one wasted request per turn against the account's per-minute
 * allowance. The first request to touch a project now probes it and the rest
 * wait for its answer.
 */
const projectProbes = new Map<string, Promise<void>>();

function projectHeaderIsRejected(projectId: string): boolean {
  const at = rejectedProjects.get(projectId);
  if (at === undefined) {
    return false;
  }
  if (Date.now() - at > PROJECT_REJECTION_TTL_MS) {
    rejectedProjects.delete(projectId);
    return false;
  }
  return true;
}

/**
 * Endpoints that failed while a later one served the same request, and when.
 * The primary host can be down while the fallback is healthy, so without this
 * every request pays a doomed round trip before failing over.
 */
const degradedEndpoints = new Map<string, number>();
const ENDPOINT_DEGRADED_TTL_MS = 5 * 60 * 1000;

function endpointIsDegraded(baseUrl: string): boolean {
  const at = degradedEndpoints.get(baseUrl);
  if (at === undefined) {
    return false;
  }
  if (Date.now() - at > ENDPOINT_DEGRADED_TTL_MS) {
    // The TTL doubles as a probe: once it lapses the endpoint is tried first
    // again, so a recovered host is picked back up on its own.
    degradedEndpoints.delete(baseUrl);
    return false;
  }
  return true;
}

/**
 * Endpoints to try, healthy ones first and configured order kept within each
 * group. A degraded endpoint is demoted rather than dropped, so it still
 * serves when everything else is down.
 */
function orderedEndpoints(): string[] {
  const healthy = BASE_URLS.filter((url) => !endpointIsDegraded(url));
  const degraded = BASE_URLS.filter((url) => endpointIsDegraded(url));
  return [...healthy, ...degraded];
}

/** Exposed for tests; the memo is module state that would otherwise leak. */
export function resetEndpointHealth(): void {
  degradedEndpoints.clear();
  gates.clear();
  rejectedProjects.clear();
  projectProbes.clear();
  lastReportedHost = undefined;
}

/**
 * Requests allowed to be waiting for upstream acceptance at once, per account.
 *
 * Both hosts meter an account by requests per minute, and Claude Code opens
 * several turns at once (the main turn plus its haiku-class background calls),
 * so an unthrottled salvo spends the whole allowance in one second and drops
 * every account into cooldown together. Copilot Chat never hit this because it
 * only ever has a single turn in flight.
 *
 * The slot is held only until the upstream accepts the request, not for the
 * life of the stream, so this paces request *starts* without serialising
 * parallel answers.
 */
interface Gate {
  active: number;
  waiting: (() => void)[];
}

const gates = new Map<string, Gate>();

async function acquireSlot(accountId: string | undefined): Promise<() => void> {
  const limit = Config.maxConcurrentRequestsPerAccount();
  if (!accountId || limit <= 0) {
    return () => undefined;
  }

  let gate = gates.get(accountId);
  if (!gate) {
    gate = { active: 0, waiting: [] };
    gates.set(accountId, gate);
  }
  const held = gate;

  if (held.active >= limit) {
    // The slot is handed over on release rather than re-counted here, so two
    // waiters resuming in the same tick cannot both slip past the limit.
    await new Promise<void>((resolve) => held.waiting.push(resolve));
  } else {
    held.active += 1;
  }

  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const next = held.waiting.shift();
    if (next) {
      next();
      return;
    }
    held.active -= 1;
    if (held.active <= 0 && held.waiting.length === 0) {
      gates.delete(accountId);
    }
  };
}

export interface GenerateParams {
  model: string;
  request: GeminiRequest;
  accessToken: string;
  projectId?: string;
  /** Upstream request category — 'agent' for tool-using coding sessions. */
  requestType?: string;
  /** Whose rate limit this request draws on; used to pace concurrent starts. */
  accountId?: string;
  /** The signed-in address, which decides how the client identifies itself. */
  accountEmail?: string;
  signal?: AbortSignal;
}

/** An error returned by the Cloud Code endpoints, classified for retry logic. */
export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly body: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }

  /** True when another account (or waiting) could succeed. */
  get isRateLimit(): boolean {
    return (
      this.status === 429 ||
      /resource_exhausted|quota|rate limit/i.test(`${this.message} ${this.body}`)
    );
  }

  get isAuthFailure(): boolean {
    return this.status === 401;
  }

  /**
   * True when the upstream refused this *account* rather than the request.
   *
   * Another account can still serve, and — the part that matters to the
   * callers — the client's own credentials are not what was rejected.
   */
  get isForbidden(): boolean {
    return this.status === 403;
  }

  /** True when only the account holder can clear the refusal. */
  get needsUserAction(): boolean {
    return this.status === 403 && ACCOUNT_LEVEL_403.test(`${this.message} ${this.body}`);
  }
}

/**
 * A stream that stopped partway: the upstream went quiet for longer than the
 * request timeout, or the connection dropped after the response had begun.
 *
 * Before this the failure surfaced as a bare "aborted" — nothing to say what
 * had happened, and nothing a caller could tell apart from a real refusal. As
 * a 504 it is worth one more attempt when nothing has been shown yet.
 */
export class StreamBrokenError extends UpstreamError {
  constructor(message: string) {
    super(message, 504, '');
    this.name = 'StreamBrokenError';
  }
}

/**
 * A request answered with the upstream's notice that the model is withdrawn
 * ("Gemini 3.5 Flash is no longer available. Please switch to …") instead of
 * a reply. Not a failure of the account or the request: the model is gone for
 * everyone, and the request belongs on the model the notice names.
 */
export class ModelRetiredError extends UpstreamError {
  constructor(
    /** The upstream id the request was sent to. */
    readonly modelId: string,
    /** The model the notice names as withdrawn, e.g. "Gemini 3.5 Flash". */
    readonly retiredName: string,
    /** The model the notice says to use instead, when it names one. */
    readonly successorName: string | undefined,
    notice: string,
  ) {
    super(notice, 410, '');
    this.name = 'ModelRetiredError';
  }
}

/**
 * Pass a stream through, throwing {@link ModelRetiredError} when the whole of
 * it is the withdrawal notice.
 *
 * The caller has to learn that before any of the notice reaches the user, so
 * a reply made only of visible text is held back until it is clearly not the
 * notice — a few dozen characters, or the first reasoning or tool call.
 */
export async function* screenForRetirement(
  modelId: string,
  chunks: AsyncIterable<GeminiResponse>,
): AsyncGenerator<GeminiResponse> {
  const held: GeminiResponse[] = [];
  let heldText: string | undefined = '';

  for await (const chunk of chunks) {
    if (heldText === undefined) {
      yield chunk;
      continue;
    }
    const text = plainTextOf(chunk);
    heldText = text === undefined ? undefined : heldText + text;
    held.push(chunk);
    if (heldText !== undefined && couldBeNotice(heldText)) {
      continue;
    }
    heldText = undefined;
    yield* held.splice(0);
  }

  throwIfRetired(modelId, heldText);
  yield* held;
}

function throwIfRetired(modelId: string, text: string | undefined): void {
  const notice = text === undefined ? undefined : retirementNotice(text);
  if (notice) {
    throw new ModelRetiredError(modelId, notice.retiredName, notice.successorName, notice.text);
  }
}

/**
 * 403 bodies that name the account, not the request.
 *
 * The endpoints answer with 403 both when they dislike `x-goog-user-project`
 * and when they have refused the account itself, and the two need opposite
 * handling: the first is fixed by dropping a header, the second only by using
 * a different account.
 */
const ACCOUNT_LEVEL_403 =
  /verify your account|verification (is )?required|age verification|account (has been |is )?(suspended|disabled|closed|blocked)|not eligible|user location is not supported|not available in your (country|region)/i;

/** Whether a 403 could plausibly be about the project header. */
function couldBeProjectRejection(error: HttpError): boolean {
  return !ACCOUNT_LEVEL_403.test(`${error.message} ${error.body}`);
}

/**
 * Talks to Antigravity's Cloud Code endpoints. It owns transport concerns only:
 * endpoint failover, the project header downgrade, and unwrapping the SSE
 * envelope. Account selection and protocol translation live elsewhere.
 */
export class CloudCodeClient {
  /** Non-streaming generate. */
  async generate(params: GenerateParams): Promise<GeminiResponse> {
    const response = await this.send(':generateContent', params);
    const text = await readBody(response.stream);
    const payload = parseJson(text);
    // The internal endpoint wraps its result; the public shape is bare.
    const result = (payload?.response ?? payload ?? {}) as GeminiResponse;
    throwIfRetired(params.model, plainTextOf(result));
    return recoverLeakedCallsIn(declaredToolNames(params.request), result);
  }

  /**
   * Streaming generate. Resolves once the upstream accepted the request, so a
   * rate limit surfaces before any output is produced and can trigger a
   * different account.
   */
  async streamGenerate(params: GenerateParams): Promise<AsyncGenerator<GeminiResponse>> {
    const response = await this.send(':streamGenerateContent?alt=sse', params);
    const stream = response.stream;
    const idleMs = Config.requestTimeoutMs();

    async function* iterate(): AsyncGenerator<GeminiResponse> {
      // The socket timeout only notices silence on the wire; a connection that
      // keeps trickling bytes without an event in them never trips it. This
      // one counts events, which are what the caller is waiting for.
      let timer: NodeJS.Timeout | undefined;
      const watch = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          stream.destroy(
            new StreamBrokenError(
              `Antigravity sent nothing for ${Math.round(idleMs / 1000)}s, so the stream was dropped.`,
            ),
          );
        }, idleMs);
      };

      watch();
      try {
        for await (const event of parseSse(stream)) {
          watch();
          const data = event.data.trim();
          if (data === '' || data === '[DONE]') {
            continue;
          }
          const payload = parseJson(data);
          if (!payload) {
            Logger.warn(`Skipping unparsable upstream chunk: ${data.slice(0, 200)}`);
            continue;
          }
          // The upstream accepts the request, opens the stream, and only then
          // reports a rate limit or an outage — as a chunk carrying `error`
          // instead of candidates. Yielding it as if it were a response left the
          // caller with a stream that produced nothing and blamed no one; thrown
          // here, it goes through the same classification as a refusal on the
          // response headers, so the account can be rotated or backed off.
          const failure = inStreamError(payload);
          if (failure) {
            throw failure;
          }
          yield (payload.response ?? payload) as GeminiResponse;
        }
      } catch (error) {
        if (error instanceof UpstreamError || params.signal?.aborted) {
          throw error;
        }
        const reason = error instanceof Error ? error.message : String(error);
        throw new StreamBrokenError(`Antigravity's stream broke off (${reason}).`);
      } finally {
        clearTimeout(timer);
      }
    }

    return recoverLeakedCalls(
      declaredToolNames(params.request),
      screenForRetirement(params.model, iterate()),
    );
  }

  /** Pace the request against the account's allowance, then dispatch it. */
  private async send(path: string, params: GenerateParams) {
    const release = await acquireSlot(params.accountId);
    try {
      return await this.dispatch(path, params);
    } finally {
      release();
    }
  }

  private async dispatch(path: string, params: GenerateParams) {
    const body = this.buildBody(params);
    const serialized = JSON.stringify(body);

    // Claim the probe before the first await, so exactly one request per
    // project goes looking and the others read the answer it brings back.
    const projectId = params.projectId;
    let endProbe: (() => void) | undefined;
    if (projectId !== undefined && !projectHeaderIsRejected(projectId)) {
      const running = projectProbes.get(projectId);
      if (running) {
        await running;
      } else {
        projectProbes.set(
          projectId,
          new Promise<void>((resolve) => {
            endProbe = () => {
              projectProbes.delete(projectId);
              resolve();
            };
          }),
        );
      }
    }

    try {
      return await this.attempt(path, params, serialized);
    } finally {
      // Settles on the response headers, not the end of the stream: by then the
      // verdict is in, and a request that failed for some other reason simply
      // leaves the next one to probe again.
      endProbe?.();
    }
  }

  private async attempt(path: string, params: GenerateParams, serialized: string) {
    let projectHeaderDisabled =
      params.projectId !== undefined && projectHeaderIsRejected(params.projectId);
    /** Set once the header has been dropped; confirmed by what came back. */
    let pendingRejection: string | undefined;
    let lastError: unknown;
    const budget: RetryBudget = { remainingMs: RETRY_BUDGET_MS };

    /**
     * Remember that the project header was the problem — but only when the
     * request sent without it got past the permission check. Being served
     * proves it, and so does any other refusal (a rate limit says the caller
     * was allowed in and then metered). Another 403 proves nothing about the
     * header, which is how an account-level refusal used to take a project's
     * header out of every request for an hour.
     */
    const settleProjectVerdict = (error?: unknown) => {
      if (pendingRejection === undefined) {
        return;
      }
      if (error instanceof HttpError && error.status === 403) {
        return;
      }
      rejectedProjects.set(pendingRejection, Date.now());
      pendingRejection = undefined;
    };

    // Two passes: the second one runs only when the project header was the
    // reason for a 403.
    for (let attempt = 0; attempt < 2; attempt++) {
      let justDisabledProjectHeader = false;

      // Re-read each pass: a 403 retry should still skip a host that just
      // proved to be degraded.
      const endpoints = orderedEndpoints();

      for (let index = 0; index < endpoints.length; index++) {
        const baseUrl = endpoints[index];
        const url = `${baseUrl}${path}`;
        try {
          const response = await requestWithTransientRetry(
            url,
            {
              method: 'POST',
              headers: this.buildHeaders(params, projectHeaderDisabled),
              body: serialized,
              timeoutMs: Config.requestTimeoutMs(),
              proxyUrl: Config.upstreamProxyUrl(),
              signal: params.signal,
            },
            budget,
          );
          // Serving a request clears any doubt about this host.
          degradedEndpoints.delete(baseUrl);
          settleProjectVerdict();
          reportServingHost(baseUrl);
          return response;
        } catch (error) {
          // Only the project header is worth a second pass. A 403 that names
          // the account ("Verify your account to continue") comes back
          // identically without the header, so it is surfaced straight away
          // and the caller rotates to a different account instead.
          if (
            !projectHeaderDisabled &&
            error instanceof HttpError &&
            error.status === 403 &&
            params.projectId &&
            couldBeProjectRejection(error)
          ) {
            lastError = error;
            Logger.warn('Upstream rejected the project header; retrying without it');
            pendingRejection = params.projectId;
            projectHeaderDisabled = true;
            justDisabledProjectHeader = true;
            break;
          }

          // A 429 from the production host while a preferred host is sidelined
          // is that host refusing the client, not the account running out —
          // it says so for every account in turn, and with no retry delay. It
          // is recorded as an outage so the caller does not put twelve
          // accounts on cooldown over it, and the host is demoted like any
          // other failure so the next request goes back to probing the
          // preferred ones — which is where recovery actually comes from.
          const refused = isClientRefusal(error, baseUrl);
          const failure = refused
            ? new UpstreamError(
                "Antigravity's preferred hosts are unavailable and the production host is " +
                  `refusing this client (HTTP ${(error as HttpError).status}); this is an outage, ` +
                  'not an account limit — retry shortly',
                503,
                '',
              )
            : error;
          lastError = failure;
          if (refused && !degradedEndpoints.has(baseUrl)) {
            // Demoted even when it is the last host in line: with every host
            // sidelined the configured order applies again, so the next
            // request probes the preferred host first instead of paying
            // another refused round trip here.
            Logger.warn(`Upstream ${url} refused this client (${describe(error)})`);
            degradedEndpoints.set(baseUrl, Date.now());
          }

          const hasNextEndpoint = index + 1 < endpoints.length;
          if (!hasNextEndpoint || !shouldFailover(failure)) {
            if (failure instanceof HttpError && failure.status === 429) {
              // The body is the only thing that tells an account's spent quota
              // from a limit on this client or a request the upstream refuses
              // outright, and none of those leave any other trace.
              Logger.warn(
                `Upstream ${baseUrl} answered 429 for ${params.model}: ${excerpt(failure.body)}`,
              );
            }
            settleProjectVerdict(error);
            throw toUpstreamError(failure);
          }
          // Only demote when a later endpoint can still be tried — a failure
          // with nowhere left to fail over says nothing about this host.
          if (!degradedEndpoints.has(baseUrl)) {
            Logger.warn(
              `Upstream ${url} failed (${describe(error)}); preferring the next endpoint for ` +
                `${ENDPOINT_DEGRADED_TTL_MS / 60_000}m`,
            );
          }
          degradedEndpoints.set(baseUrl, Date.now());
        }
      }

      // The second pass exists only to redo the call without the header the
      // upstream just rejected; anything else is already final.
      if (!justDisabledProjectHeader) {
        break;
      }
    }

    settleProjectVerdict(lastError);
    throw toUpstreamError(lastError);
  }

  private buildBody(params: GenerateParams): GeminiInternalRequest {
    const body: GeminiInternalRequest = {
      requestId: officialRequestId(),
      request: orderForCaching(params.request, params.accountId),
      model: params.model,
      // A bare product token, not the versioned header string.
      userAgent: bodyUserAgent(params.accountEmail),
      requestType: params.requestType ?? 'agent',
      enabledCreditTypes: [...CREDIT_TYPES],
    };
    if (params.projectId) {
      body.project = params.projectId;
    }
    return body;
  }

  private buildHeaders(params: GenerateParams, projectHeaderDisabled: boolean) {
    const identity = clientIdentity(params.accountId);
    const headers: Record<string, string> = {
      authorization: `Bearer ${params.accessToken}`,
      'content-type': 'application/json',
      'user-agent': currentUserAgent(),
      // What a real Antigravity install reports about itself. Without these the
      // endpoints treat the caller as an unrecognised client.
      'x-client-name': 'antigravity',
      'x-client-version': currentVersion(),
      'x-machine-id': identity.machineId,
      'x-vscode-sessionid': identity.sessionId,
      ...modelSpecificHeaders(params.model),
    };
    if (params.projectId && !projectHeaderDisabled && !PLACEHOLDER_PROJECTS.has(params.projectId)) {
      headers['x-goog-user-project'] = params.projectId;
    }
    return headers;
  }
}

/**
 * Re-emit the request with its stable fields first and the conversation last.
 *
 * Upstream prompt caching matches on a byte prefix, so anything that moves
 * between turns has to come after everything that does not — otherwise each
 * turn produces a fresh prefix and pays full price for a system prompt and a
 * tool list that never changed. Key order is the only thing this changes.
 */
function orderForCaching(request: GeminiRequest, accountId: string | undefined): GeminiRequest {
  const { contents, ...stable } = request;
  const ordered: GeminiRequest = {
    ...(stable.systemInstruction ? { systemInstruction: stable.systemInstruction } : {}),
    ...(stable.tools ? { tools: stable.tools } : {}),
    ...(stable.toolConfig ? { toolConfig: stable.toolConfig } : {}),
    ...(stable.generationConfig ? { generationConfig: stable.generationConfig } : {}),
    ...(stable.safetySettings ? { safetySettings: stable.safetySettings } : {}),
    // Ties the turns of one conversation together upstream; stable per account.
    ...(accountId ? { sessionId: sessionIdFor(accountId) } : {}),
    contents: contents ?? [],
  } as GeminiRequest;

  // Anything the mappers add that is not named above still has to survive.
  const carry = ordered as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(stable)) {
    if (!(key in carry)) {
      carry[key] = value;
    }
  }
  return ordered;
}

/**
 * Say which host is serving, once per change rather than per request.
 *
 * The production host meters the whole client, so traffic silently drifting
 * onto it after the sandbox hosts were demoted is the first thing to look for
 * when every account reads as rate limited — and until now the log never said
 * it had happened.
 */
let lastReportedHost: string | undefined;

function reportServingHost(baseUrl: string): void {
  if (baseUrl === lastReportedHost) {
    return;
  }
  lastReportedHost = baseUrl;
  const preferred = baseUrl === BASE_URLS[0];
  const message = `Upstream requests are now served by ${baseUrl}`;
  if (preferred) {
    Logger.info(message);
  } else {
    Logger.warn(`${message} — the preferred host is degraded, and this one is metered per client`);
  }
}

/**
 * Ask one host, re-asking it after a transient refusal before giving up on it.
 * Anything that is not transient — or arrives once the retries are spent — is
 * thrown for the caller's failover logic.
 */
async function requestWithTransientRetry(
  url: string,
  options: Parameters<typeof httpRequest>[1],
  budget: RetryBudget,
) {
  for (let retry = 0; ; retry++) {
    try {
      return await httpRequest(url, options);
    } catch (error) {
      if (!isTransient(error) || options?.signal?.aborted) {
        throw error;
      }
      const schedule = isCapacityRefusal(error) ? capacityRetryDelaysMs : transientRetryDelaysMs;
      const delayMs = schedule[retry];
      if (delayMs === undefined || delayMs > budget.remainingMs) {
        throw error;
      }
      budget.remainingMs -= delayMs;
      Logger.warn(
        `Upstream ${url} answered ${describe(error)}; asking the same host again in ${delayMs}ms`,
      );
      await sleep(delayMs, options?.signal);
    }
  }
}

/** A refusal the same host is likely to withdraw within seconds. */
function isTransient(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    (error.status === 502 || error.status === 503 || error.status === 504)
  );
}

/** A 503 about the model's pool being full, not about the host. */
function isCapacityRefusal(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    error.status === 503 &&
    /no capacity|capacity available|overloaded/i.test(`${error.message} ${error.body}`)
  );
}

/**
 * True when the production host rate limited a request while a preferred host
 * is sidelined — its way of refusing the client as a whole, which no account
 * can do anything about.
 */
function isClientRefusal(error: unknown, baseUrl: string): boolean {
  return (
    error instanceof HttpError &&
    error.status === 429 &&
    baseUrl === PRODUCTION_URL &&
    BASE_URLS.some((url) => url !== PRODUCTION_URL && degradedEndpoints.has(url))
  );
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function shouldFailover(error: unknown): boolean {
  if (error instanceof UpstreamError) {
    // Already classified — a production refusal arrives here as a 503.
    return (error.status ?? 0) >= 500;
  }
  if (error instanceof HttpError) {
    // Deliberately not 429: both hosts meter the same account, so failing over
    // is a guaranteed second rate limit that doubles the pressure exactly when
    // the account has none left — and it demoted a perfectly healthy endpoint
    // for five minutes over a condition that was never the endpoint's fault.
    // Rotating to another account is the real fallback for a rate limit.
    return error.status >= 500;
  }
  // Network-level failures are worth retrying against the other host.
  return true;
}

function toUpstreamError(error: unknown): UpstreamError {
  if (error instanceof UpstreamError) {
    return error;
  }
  if (error instanceof HttpError) {
    return new UpstreamError(error.message, error.status, error.body, retryAfterOf(error));
  }
  const message = error instanceof Error ? error.message : String(error);
  return new UpstreamError(message, undefined, '');
}

function retryAfterOf(error: HttpError): number | undefined {
  const header = error.headers['retry-after'];
  const value = Array.isArray(header) ? header[0] : header;
  if (value) {
    const seconds = Number.parseInt(value, 10);
    if (Number.isFinite(seconds)) {
      return seconds;
    }
  }
  return retryDelayOf(error.body);
}

/**
 * The wait Google actually asks for. These endpoints answer a 429 with a
 * `google.rpc.RetryInfo` detail (`"retryDelay": "27s"`) and no `retry-after`
 * header, so without reading the body every rate limit fell back to a blind
 * doubling that locked a healthy account out for minutes over a window that
 * had already reopened.
 */
function retryDelayOf(body: string): number | undefined {
  const text = body.trim();
  if (text === '' || !/retryDelay|quotaResetDelay/.test(text)) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(text);
    const payload = Array.isArray(parsed) ? parsed[0] : parsed;
    const details = payload?.error?.details;
    if (Array.isArray(details)) {
      for (const detail of details) {
        // `ErrorInfo` carries the same wait as `quotaResetDelay` when the
        // body has no `RetryInfo`.
        const seconds =
          parseDuration(detail?.retryDelay) ?? parseDuration(detail?.metadata?.quotaResetDelay);
        if (seconds !== undefined) {
          return seconds;
        }
      }
    }
  } catch {
    // Fall through to the raw scan — a truncated body still carries the delay.
  }

  const match = /"(?:retryDelay|quotaResetDelay)"\s*:\s*"?(\d+(?:\.\d+)?)s?"?/.exec(text);
  return match ? parseDuration(`${match[1]}s`) : undefined;
}

/** The start of an error body, on one line, for the log. */
function excerpt(body: string): string {
  const text = body.replace(/\s+/g, ' ').trim();
  if (text === '') {
    return '(empty body)';
  }
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

/** Seconds in a protobuf duration string like `"27s"` or `"1.5s"`. */
function parseDuration(value: unknown): number | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const seconds = Number.parseFloat(value.replace(/s$/, ''));
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
}

function describe(error: unknown): string {
  // The message carries what the body said, and for a 503 that is the only
  // clue to whether the host is overloaded or the model is.
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

/**
 * The `UpstreamError` for a stream chunk that carries a failure instead of a
 * candidate, or `undefined` when the chunk is an ordinary response.
 *
 * Both shapes are seen in the wild: the bare `{ "error": … }` of the public
 * API, and the internal envelope's `{ "response": { "error": … } }`. The status
 * is taken from `code` when it is an HTTP status and inferred from `status`
 * otherwise, so that a `RESOURCE_EXHAUSTED` arriving mid-stream backs the
 * account off exactly as the same refusal on the response headers would.
 */
function inStreamError(payload: any): UpstreamError | undefined {
  const failure = payload?.error ?? payload?.response?.error;
  if (!failure || typeof failure !== 'object') {
    return undefined;
  }

  const body = JSON.stringify(failure);
  const status = typeof failure.code === 'number' && failure.code >= 400 && failure.code < 600
    ? failure.code
    : statusFromName(failure.status);
  const message = typeof failure.message === 'string' && failure.message !== ''
    ? failure.message
    : `Upstream ended the stream with ${failure.status ?? 'an error'}`;

  Logger.warn(`Upstream reported an error inside the stream: ${describe(new Error(message))}`);
  return new UpstreamError(message, status, body, retryDelayOf(body));
}

/** HTTP status for the gRPC status names the upstream sends mid-stream. */
function statusFromName(name: unknown): number | undefined {
  switch (name) {
    case 'RESOURCE_EXHAUSTED':
      return 429;
    case 'UNAUTHENTICATED':
      return 401;
    case 'PERMISSION_DENIED':
      return 403;
    case 'INVALID_ARGUMENT':
    case 'FAILED_PRECONDITION':
      return 400;
    case 'UNAVAILABLE':
      return 503;
    case 'INTERNAL':
    case 'UNKNOWN':
      return 500;
    default:
      return undefined;
  }
}

function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
