import * as http from 'http';
import { AccountLease, LeaseContext, NoAccountAvailableError } from '../accounts/accountLease';
import { GATEWAY_GENERATION, GATEWAY_GENERATION_HEADER } from './probe';
import { AnthropicStreamMapper } from '../protocol/anthropic/stream';
import { toGeminiRequest } from '../protocol/anthropic/request';
import { toAnthropicResponse } from '../protocol/anthropic/response';
import { AnthropicRequest } from '../protocol/anthropic/types';
import { GeminiRequest, GeminiResponse, SAFETY_SETTINGS, UsageMetadata, textOf } from '../protocol/gemini';
import { isAnswerImage } from '../protocol/images';
import { ChatStreamMapper, toChatCompletion } from '../protocol/openai/chatStream';
import { chatToGemini, responsesToGemini } from '../protocol/openai/request';
import { ResponsesStreamMapper, toResponsesResponse } from '../protocol/openai/responsesStream';
import { ChatCompletionsRequest, ImageGenerationRequest, ResponsesRequest } from '../protocol/openai/types';
import { CloudCodeClient, StreamBrokenError, UpstreamError } from '../upstream/cloudCodeClient';
import {
  applyGenerationConstraints,
  budgetForEffort,
  describeThinking,
  noteEffort,
} from '../upstream/constraints';
import {
  EmptyResponseError,
  EmptyResponseWatch,
  Silence,
  describeSilence,
  describeTail,
  retryAfter,
} from '../upstream/emptyResponse';
import { ModelCatalog } from '../upstream/modelCatalog';
import {
  UltracodeState,
  describeUltracode,
  noteUltracode,
  ultracodeFor,
} from '../upstream/ultracode';
import { WINDOW_HEADER } from '../integrations/window';
import { Logger } from '../utils/logger';

/** Refuse request bodies larger than this — a runaway client would exhaust memory. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;
/** What a client is told to wait when every account was refused upstream. */
const FORBIDDEN_RETRY_AFTER_SECONDS = 60;
/** Each image is a full, billed turn; `n` beyond this is clamped. */
const MAX_IMAGES_PER_REQUEST = 4;
/** Rough characters-per-token ratio for count_tokens. */
const CHARS_PER_TOKEN = 3.7;
/**
 * The text an Anthropic answer carries when the model ended its turn with
 * nothing to say. Anthropic clients expect at least one content block, and
 * whitespace alone is refused when the message is sent back on the next turn.
 */
const ANTHROPIC_PLACEHOLDER = '.';

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
};

/** Minimal contract the protocol stream mappers satisfy. */
interface StreamMapper {
  start?(): string;
  push(chunk: GeminiResponse): string;
  finish(): string;
  error(message: string): string;
  usage(): UsageMetadata;
}

export interface GatewayDeps {
  lease: AccountLease;
  client: CloudCodeClient;
  catalog: ModelCatalog;
  /** Bearer key clients must present. */
  apiKey: string;
  /** The model Claude Code's background work was wired to, if one was picked. */
  claudeCodeBackgroundModel?: () => string | undefined;
}

/**
 * Local HTTP gateway that speaks the Anthropic and OpenAI protocols on
 * 127.0.0.1 and forwards to the Antigravity models using the leased Google
 * account. Claude Code and Codex are pointed at it.
 */
export class GatewayServer {
  private server: http.Server | undefined;
  private port = 0;
  /** Further ports served alongside the first; see `listenAlso`. */
  private readonly extra = new Map<number, http.Server>();

  constructor(private readonly deps: GatewayDeps) {}

  get running(): boolean {
    return this.server !== undefined;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get apiKey(): string {
    return this.deps.apiKey;
  }

  async start(port: number): Promise<number> {
    if (this.server) {
      return this.port;
    }

    const server = await this.listen(port);
    this.server = server;
    this.port = (server.address() as { port: number }).port;
    Logger.info(`Gateway listening on ${this.url}`);
    return this.port;
  }

  /**
   * Serve `port` as well. The gateway keeps its first port, so an agent
   * already pointed there is not cut off mid-turn.
   */
  async listenAlso(port: number): Promise<void> {
    if (!this.server || port === this.port || this.extra.has(port)) {
      return;
    }
    this.extra.set(port, await this.listen(port));
    Logger.info(`Gateway also listening on http://127.0.0.1:${port}`);
  }

  /** True when the gateway answers on `port`. */
  listensOn(port: number): boolean {
    return this.server !== undefined && (port === this.port || this.extra.has(port));
  }

  private async listen(port: number): Promise<http.Server> {
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        Logger.error('Gateway handler crashed', error);
        if (!res.headersSent) {
          sendJson(res, 500, errorBody('api_error', describe(error)));
        } else {
          res.end();
        }
      });
    });
    // Agent sessions idle between turns; the default 5s timeout would cut them.
    server.keepAliveTimeout = 120_000;
    server.headersTimeout = 125_000;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    return server;
  }

  async stop(): Promise<void> {
    const servers = [...(this.server ? [this.server] : []), ...this.extra.values()];
    this.server = undefined;
    this.extra.clear();
    if (servers.length === 0) {
      return;
    }
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections?.();
            server.close(() => resolve());
          }),
      ),
    );
    Logger.info('Gateway stopped');
  }

  // ── Routing ────────────────────────────────────────────────────────────────

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.url);
    const route = `${req.method} ${url.pathname}`;

    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      (url.pathname === '/health' || url.pathname === '/api/hello')
    ) {
      if (req.method === 'HEAD') {
        res.writeHead(200);
        res.end();
        return;
      }
      sendJson(res, 200, { status: 'ok', models: this.deps.catalog.listAll().length });
      return;
    }

    if (!this.isAuthorized(req)) {
      sendJson(res, 401, errorBody('authentication_error', 'Invalid or missing API key'));
      return;
    }

    switch (route) {
      case 'GET /v1/models':
        sendJson(res, 200, this.listModels());
        return;
      case 'POST /v1/messages':
        await this.handleAnthropicMessages(req, res);
        return;
      case 'POST /v1/messages/count_tokens':
        await this.handleCountTokens(req, res);
        return;
      case 'POST /v1/responses':
        await this.handleResponses(req, res);
        return;
      case 'POST /v1/chat/completions':
        await this.handleChatCompletions(req, res);
        return;
      case 'POST /v1/images/generations':
        await this.handleImageGenerations(req, res);
        return;
      default:
        sendJson(res, 404, errorBody('not_found_error', `No route for ${route}`));
    }
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    const bearer = header(req, 'authorization')?.replace(/^Bearer\s+/i, '');
    const apiKeyHeader = header(req, 'x-api-key');
    return bearer === this.deps.apiKey || apiKeyHeader === this.deps.apiKey;
  }

  private listModels() {
    const created = Math.floor(Date.now() / 1000);
    return {
      object: 'list',
      data: this.deps.catalog.listAll().map((model) => ({
        id: model.id,
        object: 'model',
        created,
        owned_by: 'antigravity',
        display_name: model.displayName,
        context_window: model.maxInputTokens,
        max_output_tokens: model.maxOutputTokens,
      })),
    };
  }

  // ── Anthropic ──────────────────────────────────────────────────────────────

  private async handleAnthropicMessages(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const body = await readJsonBody<AnthropicRequest>(req);
    if (!body?.model || !Array.isArray(body.messages)) {
      sendJson(res, 400, errorBody('invalid_request_error', 'model and messages are required'));
      return;
    }

    const abort = abortOnClose(res);

    try {
      // Read once: it depends on the conversation, not on the account serving it.
      const ultracode = ultracodeFor(body);
      const model = this.claudeCodeModel(req, body.model);
      await this.deps.lease.run(model, async (context) => {
        const request = this.prepareAnthropicRequest(body, context, ultracode);
        Logger.info(
          `Anthropic request: requested=${body.model}, model=${context.model.id}, account=${context.email}, stream=${body.stream === true}, ` +
            `${describeThinking(request, body.output_config?.effort)}, ${describeUltracode(ultracode)}`,
        );

        if (body.stream) {
          await this.pipeStream(
            res,
            request,
            context,
            abort.signal,
            () => {
              const mapper = new AnthropicStreamMapper(context.model.id);
              return {
                start: () => mapper.start(),
                push: (chunk) => mapper.push(chunk),
                finish: () => mapper.finish(),
                error: (message) => mapper.error(message),
                usage: () => mapper.usageMetadata(),
              };
            },
            ANTHROPIC_PLACEHOLDER,
          );
          return;
        }

        const response = await this.generateTurn(request, context, abort.signal, ANTHROPIC_PLACEHOLDER);
        sendJson(res, 200, toAnthropicResponse(response, context.model.id));
      }, abort.signal, sessionOf(req, body), windowOf(req));
    } catch (error) {
      this.reportFailure(res, error);
    }
  }

  /**
   * The model a Claude Code request is served on.
   *
   * Claude Code names some of its calls with a Claude id of its own choosing,
   * whatever its settings say — `claude-opus-4-6` with a 1k thinking budget
   * for the checks it runs around tool calls, a dated haiku id for others —
   * and the ANTHROPIC_DEFAULT_*_MODEL overrides never reach them. No account
   * offers those ids exactly, so the catalog resolved them by family onto the
   * best Claude model there was: a user who had picked Gemini found Opus 4.6
   * answering beside it and its allowance spent on background checks.
   *
   * Such a call is background work, so it goes where Claude Code's background
   * work was wired, else to the account's fast model through the haiku alias.
   * An id some account serves as-is — `claude-opus-4-6-thinking` picked on
   * purpose — is left alone, as is every other client.
   */
  private claudeCodeModel(req: http.IncomingMessage, requested: string): string {
    const id = requested.trim().toLowerCase();
    if (!isClaudeCode(req) || !id.startsWith('claude-')) {
      return requested;
    }
    if (this.deps.catalog.listAll().some((model) => model.id.toLowerCase() === id)) {
      return requested;
    }
    const background = this.deps.claudeCodeBackgroundModel?.() || CLAUDE_CODE_BACKGROUND_ALIAS;
    Logger.info(`Claude Code asked for '${requested}', which no account offers; serving it on '${background}'`);
    return background;
  }

  /**
   * Build the Gemini request for one account. The client's own thinking budget
   * is honoured where the model allows it, then clamped to the model's limits.
   * Ultracode, when on, is restated last, after the effort note.
   */
  private prepareAnthropicRequest(
    body: AnthropicRequest,
    context: LeaseContext,
    ultracode: UltracodeState | undefined,
  ): GeminiRequest {
    const { request, requestedThinkingBudget, requestedEffort } = toGeminiRequest(
      body,
      context.model.id,
      context.model.supportsThinking,
    );

    request.generationConfig = request.generationConfig ?? {};
    if (context.model.supportsThinking) {
      request.generationConfig.thinkingConfig = {
        includeThoughts: true,
        thinkingBudget:
          requestedThinkingBudget !== undefined && requestedThinkingBudget >= 0
            ? requestedThinkingBudget
            : budgetForEffort(requestedEffort, context.model.id, context.model.thinkingBudget),
      };
    } else {
      delete request.generationConfig.thinkingConfig;
    }

    applyGenerationConstraints(request.generationConfig, context.model.id, {
      maxOutputTokens: context.model.maxOutputTokens,
      thinkingBudget: context.model.thinkingBudget,
    });
    noteEffort(request, requestedEffort);
    noteUltracode(request, body, ultracode);
    return request;
  }

  private async handleCountTokens(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const body = await readJsonBody<AnthropicRequest>(req);
    const text = JSON.stringify(body?.messages ?? []) + JSON.stringify(body?.system ?? '');
    sendJson(res, 200, { input_tokens: Math.ceil(text.length / CHARS_PER_TOKEN) });
  }

  // ── OpenAI ─────────────────────────────────────────────────────────────────

  /** Responses API — the wire format Codex uses for custom providers. */
  private async handleResponses(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const body = await readJsonBody<ResponsesRequest>(req);
    if (!body?.model) {
      sendJson(res, 400, errorBody('invalid_request_error', 'model is required'));
      return;
    }

    const abort = abortOnClose(res);

    try {
      await this.deps.lease.run(body.model, async (context) => {
        const request = this.tuneRequest(
          responsesToGemini(body, context.model.id, context.model.supportsThinking),
          context,
          body.reasoning?.effort,
        );
        Logger.info(
          `Responses request: requested=${body.model}, model=${context.model.id}, account=${context.email}, stream=${body.stream === true}, ` +
            describeThinking(request, body.reasoning?.effort),
        );

        if (body.stream) {
          await this.pipeStream(res, request, context, abort.signal, () => {
            const mapper = new ResponsesStreamMapper(context.model.id);
            return {
              start: () => mapper.start(),
              push: (chunk) => mapper.push(chunk),
              finish: () => mapper.finish(),
              error: (message) => mapper.error(message),
              usage: () => mapper.usageMetadata(),
            };
          });
          return;
        }

        const response = await this.generateTurn(request, context, abort.signal);
        sendJson(res, 200, toResponsesResponse(response, context.model.id));
      }, abort.signal, sessionOf(req, body), windowOf(req));
    } catch (error) {
      this.reportFailure(res, error);
    }
  }

  /** Chat Completions, for generic OpenAI-compatible clients. */
  private async handleChatCompletions(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const body = await readJsonBody<ChatCompletionsRequest>(req);
    if (!body?.model || !Array.isArray(body.messages)) {
      sendJson(res, 400, errorBody('invalid_request_error', 'model and messages are required'));
      return;
    }

    const abort = abortOnClose(res);
    const includeUsage = body.stream_options?.include_usage === true;

    try {
      await this.deps.lease.run(body.model, async (context) => {
        const request = this.tuneRequest(
          chatToGemini(body, context.model.id, context.model.supportsThinking),
          context,
          body.reasoning_effort,
        );
        Logger.info(
          `Chat request: requested=${body.model}, model=${context.model.id}, account=${context.email}, stream=${body.stream === true}, ` +
            describeThinking(request, body.reasoning_effort),
        );

        if (body.stream) {
          await this.pipeStream(res, request, context, abort.signal, () => {
            const mapper = new ChatStreamMapper(context.model.id);
            return {
              push: (chunk) => mapper.push(chunk),
              finish: () => mapper.finish(includeUsage),
              error: (message) => mapper.error(message),
              usage: () => mapper.usageMetadata(),
            };
          });
          return;
        }

        const response = await this.generateTurn(request, context, abort.signal);
        sendJson(res, 200, toChatCompletion(response, context.model.id));
      }, abort.signal, sessionOf(req, body), windowOf(req));
    } catch (error) {
      this.reportFailure(res, error);
    }
  }

  /**
   * OpenAI's image endpoint, for clients that generate images through it
   * rather than in a chat. Served by the image models, one turn per image.
   */
  private async handleImageGenerations(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const body = await readJsonBody<ImageGenerationRequest>(req);
    if (typeof body?.prompt !== 'string' || body.prompt.trim() === '') {
      sendJson(res, 400, errorBody('invalid_request_error', 'prompt is required'));
      return;
    }

    // Clients name OpenAI's image models; those go to the first image model.
    const imageModels = this.deps.catalog.listAll().filter((model) => model.family === 'image');
    const model = (imageModels.find((candidate) => candidate.id === body.model) ?? imageModels[0])?.id;
    if (!model) {
      sendJson(res, 400, errorBody('invalid_request_error', 'No signed-in account offers an image model'));
      return;
    }

    const count = Math.min(Math.max(Math.floor(body.n ?? 1), 1), MAX_IMAGES_PER_REQUEST);
    const abort = abortOnClose(res);

    try {
      await this.deps.lease.run(model, async (context) => {
        const request = this.tuneRequest(
          {
            contents: [{ role: 'user', parts: [{ text: body.prompt }] }],
            safetySettings: [...SAFETY_SETTINGS],
          },
          context,
        );
        Logger.info(
          `Image request: requested=${body.model ?? '(none)'}, model=${context.model.id}, account=${context.email}, n=${count}`,
        );

        const data: { b64_json?: string; url?: string }[] = [];
        for (let i = 0; i < count; i++) {
          const response = await this.generateTurn(request, context, abort.signal);
          const parts = response.candidates?.[0]?.content?.parts ?? [];
          const images = parts.filter(isAnswerImage);
          if (images.length === 0) {
            // The model answered in words — usually why it would not draw it.
            const said = textOf(parts).trim();
            throw new EmptyResponseError(`${context.model.id} returned no image${said ? `: ${said}` : '.'}`, false);
          }
          for (const { inlineData } of images) {
            data.push(
              body.response_format === 'url'
                ? { url: `data:${inlineData.mimeType || 'image/png'};base64,${inlineData.data}` }
                : { b64_json: inlineData.data },
            );
          }
        }
        sendJson(res, 200, { created: Math.floor(Date.now() / 1000), data });
      }, abort.signal, undefined, windowOf(req));
    } catch (error) {
      this.reportFailure(res, error);
    }
  }

  /**
   * Apply the account's model limits to a converted request, thinking as hard
   * as the client's reasoning effort asks: Codex sends `reasoning.effort`,
   * Chat Completions clients `reasoning_effort`. Without one the model keeps
   * its full budget.
   */
  private tuneRequest(request: GeminiRequest, context: LeaseContext, effort?: string): GeminiRequest {
    request.generationConfig = request.generationConfig ?? {};
    if (context.model.supportsThinking) {
      request.generationConfig.thinkingConfig = {
        includeThoughts: true,
        thinkingBudget: budgetForEffort(effort, context.model.id, context.model.thinkingBudget),
      };
    } else {
      delete request.generationConfig.thinkingConfig;
    }

    applyGenerationConstraints(request.generationConfig, context.model.id, {
      maxOutputTokens: context.model.maxOutputTokens,
      thinkingBudget: context.model.thinkingBudget,
    });
    noteEffort(request, effort);
    return request;
  }

  /**
   * One non-streaming turn, settling an answer that came back empty.
   *
   * The same rules as `pipeStream`: a model that ended its turn with nothing
   * to say is nudged once and then answered with that nothing — as a finished
   * turn, never as a retryable failure, because Claude Code resends a 5xx up
   * to ten times and every resend is billed for the same decision. Usage is
   * recorded for every attempt; the tokens were spent either way.
   */
  private async generateTurn(
    request: GeminiRequest,
    context: LeaseContext,
    signal: AbortSignal,
    placeholder?: string,
  ): Promise<GeminiResponse> {
    let current = request;
    for (let attempt = 0; ; attempt++) {
      const response = await this.deps.client.generate({
        model: context.model.id,
        request: current,
        accessToken: context.accessToken,
        projectId: context.projectId,
        accountId: context.accountId,
        accountEmail: context.email,
        signal,
      });
      await this.deps.lease.recordUsage(context, response.usageMetadata);

      const watch = new EmptyResponseWatch();
      watch.note(response);
      const silence = watch.silence(context.model);
      if (!silence) {
        return response;
      }

      const again = this.nextAttempt(silence, current, context, attempt, signal);
      if (again) {
        current = again;
        continue;
      }
      if (silence.kind === 'finished') {
        return placeholder && !silence.thought ? withText(response, placeholder) : response;
      }
      throw new EmptyResponseError(silence.message, silence.kind === 'cutOff');
    }
  }

  /**
   * Log a silence and return the request to try next, or `undefined` when the
   * turn has to be settled as it stands.
   */
  private nextAttempt(
    silence: Silence,
    request: GeminiRequest,
    context: LeaseContext,
    attempt: number,
    signal: AbortSignal,
  ): GeminiRequest | undefined {
    Logger.warn(
      `${context.email} on ${context.model.id}: ${describeSilence(silence)}; ` +
        `the request ended with ${describeTail(request)}`,
    );
    const again = attempt === 0 && !signal.aborted ? retryAfter(silence, request) : undefined;
    if (again) {
      Logger.info(
        again === request ? 'Asking once more, unchanged' : 'Asking once more, with a nudge to continue',
      );
    }
    return again;
  }

  // ── Streaming ──────────────────────────────────────────────────────────────

  /**
   * Shared SSE pump.
   *
   * Nothing is written to the client until the upstream produces content. The
   * headers used to go out as soon as the upstream accepted the request, which
   * meant a failure arriving *inside* the stream — a rate limit reported after
   * the 200, or a stream that closed without a word in it — could only be
   * turned into an SSE `error` event on a response that had already committed
   * to succeeding. Holding them back keeps that failure an ordinary one: it
   * propagates out of here, the lease tries the next account, and only a
   * refusal every account shares reaches the client.
   *
   * A stream that closed with no answer is settled here, before anything is
   * sent. A model that ended its turn with nothing to say is nudged once, then
   * its turn ends as it chose — returning that as a retryable 502 had Claude
   * Code resend it up to ten times, each attempt billed, each as silent as the
   * first. Only a stream cut off before it finished is a retryable failure.
   */
  private async pipeStream(
    res: http.ServerResponse,
    request: GeminiRequest,
    context: LeaseContext,
    signal: AbortSignal,
    createMapper: () => StreamMapper,
    placeholder?: string,
  ): Promise<void> {
    let current = request;
    for (let attempt = 0; ; attempt++) {
      const mapper = createMapper();
      let silence: Silence | undefined;
      try {
        silence = await this.pumpOnce(res, current, context, signal, mapper);
      } catch (error) {
        // A stream that broke off before anything was sent is asked again
        // once, unchanged; after that the client hears about it as a 504.
        if (attempt === 0 && error instanceof StreamBrokenError && !res.headersSent && !signal.aborted) {
          Logger.warn(`${context.email} on ${context.model.id}: ${error.message} Asking once more.`);
          continue;
        }
        throw error;
      }
      if (!silence || signal.aborted) {
        return;
      }

      const again = this.nextAttempt(silence, current, context, attempt, signal);
      if (again) {
        current = again;
        continue;
      }
      if (silence.kind === 'finished') {
        endQuietly(res, mapper, placeholder);
        return;
      }
      throw new EmptyResponseError(silence.message, silence.kind === 'cutOff');
    }
  }

  /**
   * One upstream stream, mapped to the client's wire format. Returns why it
   * carried no answer when nothing has been sent yet — the response is then
   * still the caller's to settle — and `undefined` once it is complete.
   */
  private async pumpOnce(
    res: http.ServerResponse,
    request: GeminiRequest,
    context: LeaseContext,
    signal: AbortSignal,
    mapper: StreamMapper,
  ): Promise<Silence | undefined> {
    const stream = await this.deps.client.streamGenerate({
      model: context.model.id,
      request,
      accessToken: context.accessToken,
      projectId: context.projectId,
      accountId: context.accountId,
      accountEmail: context.email,
      signal,
    });

    const watch = new EmptyResponseWatch();
    let opened = false;
    /** Open the response on the first bytes that are worth sending. */
    const write = (events: string) => {
      if (events === '') {
        return;
      }
      if (!opened) {
        opened = true;
        res.writeHead(200, SSE_HEADERS);
        const opening = mapper.start?.();
        if (opening) {
          res.write(opening);
        }
      }
      res.write(events);
    };

    let silence: Silence | undefined;
    try {
      for await (const chunk of stream) {
        watch.note(chunk);
        write(mapper.push(chunk));
      }

      silence = watch.silence(context.model);
      if (silence && opened) {
        // Reasoning went out but no answer followed. It cannot be taken back,
        // so the turn closes the way the upstream closed it.
        Logger.warn(
          `${context.email} on ${context.model.id}: ${describeSilence(silence)} after output was sent`,
        );
        silence = undefined;
      }
      if (!silence) {
        write(mapper.finish());
      }
    } catch (error) {
      await this.deps.lease.recordUsage(context, mapper.usage());
      if (!opened) {
        // Nothing has been sent: let the caller decide, with the full range of
        // responses — another account, a retry, or a proper status code.
        throw error;
      }
      Logger.error('Stream failed mid-response', error);
      res.end(mapper.error(describe(error)));
      return undefined;
    }

    await this.deps.lease.recordUsage(context, mapper.usage());
    if (silence) {
      return silence;
    }
    res.end();
    return undefined;
  }

  // ── Errors ─────────────────────────────────────────────────────────────────

  private reportFailure(res: http.ServerResponse, error: unknown): void {
    if (res.headersSent) {
      res.end();
      return;
    }

    if (error instanceof NoAccountAvailableError) {
      Logger.warn(`No account available: ${error.message}`);
      sendJson(res, 503, errorBody('overloaded_error', error.message), {
        ...retryAfterHeader(error.retryAfterSeconds),
      });
      return;
    }
    if (error instanceof UpstreamError) {
      // An upstream 401/403 is about the Google account, not about the key the
      // caller presented to this gateway. Passing the status through told
      // Claude Code and Codex that their *own* credentials had been rejected,
      // and they signed themselves out over an account that had merely run out
      // or needed verifying. It is reported as an upstream failure instead.
      if (error.isAuthFailure || error.isForbidden) {
        Logger.warn(`Upstream refused every account (${error.status}): ${error.message}`);
        sendJson(
          res,
          503,
          errorBody('overloaded_error', `Antigravity refused the request: ${error.message}`),
          retryAfterHeader(error.retryAfterSeconds ?? FORBIDDEN_RETRY_AFTER_SECONDS),
        );
        return;
      }
      const status = error.isRateLimit ? 429 : (error.status ?? 502);
      Logger.warn(`Upstream error ${status}: ${error.message}`);
      sendJson(res, status, errorBody(errorTypeFor(status), error.message), {
        // A malformed request fails the same way however often it is sent, so
        // the client is told outright not to retry it.
        ...(isRetryable(status) ? retryAfterHeader(error.retryAfterSeconds) : { 'x-should-retry': 'false' }),
      });
      return;
    }

    if (error instanceof EmptyResponseError) {
      // Two different answers. A stream cut off before it finished is a blip
      // worth another attempt, so it goes back as a retryable 502 with the
      // reason in it. A prompt the upstream refused to answer would come back
      // empty however often it is sent, and the client is told so outright —
      // without that, the agents retry until they run out and print their own
      // "no response was returned", which is where this whole failure used to
      // end up with nothing to explain it. (A model that simply had nothing to
      // say never gets here: its turn is answered as finished.)
      Logger.warn(`Empty upstream response: ${error.message}`);
      if (error.retryable) {
        sendJson(res, 502, errorBody('api_error', error.message), retryAfterHeader(1));
      } else {
        sendJson(res, 400, errorBody('invalid_request_error', error.message), {
          'x-should-retry': 'false',
        });
      }
      return;
    }

    Logger.error('Gateway request failed', error);
    sendJson(res, 500, errorBody('api_error', describe(error)));
  }
}

// ── Conversations ─────────────────────────────────────────────────────────────

/**
 * The conversation a request belongs to, when the client names one, so the
 * lease can keep it on one account. Claude Code sends its session both as a
 * header and inside `metadata.user_id`; Codex sends its conversation id as a
 * header and as the prompt cache key.
 */
function sessionOf(req: http.IncomingMessage, body: unknown): string | undefined {
  const fields = body as { metadata?: { user_id?: unknown }; prompt_cache_key?: unknown } | undefined;
  const key = [
    header(req, 'x-claude-code-session-id'),
    header(req, 'session_id'),
    header(req, 'conversation_id'),
    header(req, 'x-session-id'),
    fields?.prompt_cache_key,
    fields?.metadata?.user_id,
  ].find((value): value is string => typeof value === 'string' && value.trim() !== '');
  return key ? `gateway:${key}` : undefined;
}

/** Resolved by the catalog to the account's fast model. */
const CLAUDE_CODE_BACKGROUND_ALIAS = 'claude-haiku-4-5';

/**
 * True for a request from Claude Code, CLI or VS Code extension alike: both
 * send `x-app: cli` and a `claude-cli/<version>` user agent.
 */
function isClaudeCode(req: http.IncomingMessage): boolean {
  return (
    header(req, 'x-app')?.trim().toLowerCase() === 'cli' ||
    /^claude-cli\//i.test(header(req, 'user-agent')?.trim() ?? '') ||
    header(req, 'x-claude-code-session-id') !== undefined
  );
}

/**
 * The VS Code window an agent runs in, as the header its configuration adds
 * from the environment that window gave it. Every window runs a gateway and an
 * agent reaches whichever one its config names, so this is what keeps a
 * project on the account its own window chose.
 */
function windowOf(req: http.IncomingMessage): string | undefined {
  const value = header(req, WINDOW_HEADER)?.trim();
  return value ? value : undefined;
}

// ── Settling a silent turn ────────────────────────────────────────────────────

/**
 * Answer a turn the model ended with nothing to say, as the finished turn it
 * is: the mapper has seen the upstream's finish reason and usage, so the close
 * it writes is the one a spoken turn would have had. `placeholder` is for the
 * protocols that expect at least one content block.
 */
function endQuietly(
  res: http.ServerResponse,
  mapper: StreamMapper,
  placeholder: string | undefined,
): void {
  let events = mapper.start?.() ?? '';
  if (placeholder) {
    events += mapper.push({ candidates: [{ content: { role: 'model', parts: [{ text: placeholder }] } }] });
  }
  events += mapper.finish();
  res.writeHead(200, SSE_HEADERS);
  res.end(events);
}

/** `response` with `text` added to its answer. */
function withText(response: GeminiResponse, text: string): GeminiResponse {
  const [candidate, ...rest] = response.candidates ?? [{}];
  const content = candidate.content ?? { role: 'model' as const, parts: [] };
  return {
    ...response,
    candidates: [{ ...candidate, content: { ...content, parts: [...content.parts, { text }] } }, ...rest],
  };
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────

/** Abort the upstream request when the client hangs up. */
function abortOnClose(res: http.ServerResponse): AbortController {
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  });
  return controller;
}

function header(req: http.IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error('Request body is too large');
    }
    chunks.push(chunk as Buffer);
  }

  const text = Buffer.concat(chunks).toString('utf-8');
  if (text.trim() === '') {
    return undefined;
  }
  return JSON.parse(text) as T;
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    [GATEWAY_GENERATION_HEADER]: String(GATEWAY_GENERATION),
    ...headers,
  });
  res.end(payload);
}

/** Statuses an Anthropic- or OpenAI-compatible client is right to retry. */
function isRetryable(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/** The error type clients use to decide whether a request is worth repeating. */
function errorTypeFor(status: number): string {
  if (status === 429) {
    return 'rate_limit_error';
  }
  if (status === 401 || status === 403) {
    return 'authentication_error';
  }
  if (status === 404) {
    return 'not_found_error';
  }
  if (status >= 400 && status < 500) {
    return 'invalid_request_error';
  }
  return 'api_error';
}

function retryAfterHeader(seconds: number | undefined): Record<string, string> {
  return seconds && seconds > 0 ? { 'retry-after': String(Math.ceil(seconds)) } : {};
}

export function errorBody(type: string, message: string) {
  return { type: 'error', error: { type, message } };
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
