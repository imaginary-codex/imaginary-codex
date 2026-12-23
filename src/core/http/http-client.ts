import { Agent, ProxyAgent, request as undiciRequest, type Dispatcher } from 'undici';

export const DEFAULT_PACKAGE_VERSION = '0.1.0';
export const DEFAULT_REPOSITORY_URL =
  'https://github.com/imaginary-codex/imaginary-codex';

const FORBIDDEN_UA_PATTERNS: RegExp[] = [
  /Mozilla\//i,
  /AppleWebKit\//i,
  /Chrome\//i,
  /Chromium\//i,
  /Safari\//i,
  /Firefox\//i,
  /Edg\//i,
  /Gecko\//i,
  /Trident\//i,
  /Mobile\//i,
];

const FORBIDDEN_HEADER_PATTERNS: RegExp[] = [
  /^referer$/i,
  /^origin$/i,
  /^sec-fetch-/i,
  /^sec-ch-ua/i,
];

export class HttpComplianceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HttpComplianceError';
  }
}

export class HttpTimeoutError extends Error {
  public readonly timeoutMs: number;
  public readonly url: string;

  constructor(url: string, timeoutMs: number) {
    super(`HTTP request timed out after ${timeoutMs}ms: ${url}`);
    this.name = 'HttpTimeoutError';
    this.url = url;
    this.timeoutMs = timeoutMs;
  }
}

export interface HttpRequest {
  url: string;
  method: 'GET';
  headers: Record<string, string>;
  timeoutMs: number;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface HttpTransport {
  request(req: HttpRequest): Promise<HttpResponse>;
}

export function buildHonestUserAgent(
  version = DEFAULT_PACKAGE_VERSION,
  repositoryUrl = DEFAULT_REPOSITORY_URL,
): string {
  return `imaginary-codex/${version} (+${repositoryUrl})`;
}

/**
 * Runtime compliance assertion invoked before every outbound request.
 * Enforces honest custom User-Agent, zero browser UA spoofing, and zero Referer/spoofed headers.
 */
export function assertCompliantHeaders(headers: Record<string, string>): void {
  let ua: string | undefined;

  for (const [key, value] of Object.entries(headers)) {
    for (const forbidden of FORBIDDEN_HEADER_PATTERNS) {
      if (forbidden.test(key)) {
        throw new HttpComplianceError(
          `Disallowed outbound HTTP header detected: "${key}"`,
        );
      }
    }
    if (key.toLowerCase() === 'user-agent') {
      ua = value;
    }
  }

  if (!ua || !/^imaginary-codex\/\d+\.\d+\.\d+/.test(ua)) {
    throw new HttpComplianceError(
      `Outbound request must include an honest imaginary-codex User-Agent, got: "${ua ?? ''}"`,
    );
  }

  for (const pattern of FORBIDDEN_UA_PATTERNS) {
    if (pattern.test(ua)) {
      throw new HttpComplianceError(
        `User-Agent must not contain browser spoofing tokens (${pattern.source}): "${ua}"`,
      );
    }
  }
}

export function shouldBypassProxy(
  targetUrl: string,
  noProxyEnv: string | undefined,
): boolean {
  if (!noProxyEnv) {
    return false;
  }
  const hostname = new URL(targetUrl).hostname.toLowerCase();
  const entries = noProxyEnv
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  for (const entry of entries) {
    if (entry === '*') {
      return true;
    }
    let clean = entry;
    // Strip leading wildcard (`*.example.com`) and leading dot (`.example.com`)
    if (clean.startsWith('*.')) {
      clean = clean.slice(2);
    } else if (clean.startsWith('.')) {
      clean = clean.slice(1);
    }
    // Strip optional `:port` suffix (ignoring bracketed IPv6 literals)
    if (!clean.startsWith('[')) {
      const colonIdx = clean.lastIndexOf(':');
      if (colonIdx > 0 && /^\d+$/.test(clean.slice(colonIdx + 1))) {
        clean = clean.slice(0, colonIdx);
      }
    }
    if (clean && (hostname === clean || hostname.endsWith(`.${clean}`))) {
      return true;
    }
  }
  return false;
}

export class UndiciHttpTransport implements HttpTransport {
  private readonly proxyAgents = new Map<string, ProxyAgent>();
  private readonly directAgent: Agent;
  private readonly env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
    // Short keep-alive avoids stale socket closures ("other side closed") across 6-10s polite intervals
    this.directAgent = new Agent({
      keepAliveTimeout: 4_000,
      keepAliveMaxTimeout: 4_000,
    });
  }

  private getDispatcher(targetUrl: string): Dispatcher {
    const noProxy = this.env.NO_PROXY ?? this.env.no_proxy;
    if (shouldBypassProxy(targetUrl, noProxy)) {
      return this.directAgent;
    }

    const isHttps = targetUrl.startsWith('https://');
    const proxyUrl = isHttps
      ? (this.env.HTTPS_PROXY ?? this.env.https_proxy ?? this.env.HTTP_PROXY ?? this.env.http_proxy)
      : (this.env.HTTP_PROXY ?? this.env.http_proxy);

    if (!proxyUrl) {
      return this.directAgent;
    }

    let agent = this.proxyAgents.get(proxyUrl);
    if (!agent) {
      agent = new ProxyAgent({
        uri: proxyUrl,
        keepAliveTimeout: 4_000,
        keepAliveMaxTimeout: 4_000,
      });
      this.proxyAgents.set(proxyUrl, agent);
    }
    return agent;
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, req.timeoutMs);

    try {
      const dispatcher = this.getDispatcher(req.url);
      const response = await undiciRequest(req.url, {
        method: req.method,
        headers: req.headers,
        signal: controller.signal,
        dispatcher,
      });
      const body = await response.body.text();
      const normalizedHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(response.headers)) {
        if (typeof value === 'string') {
          normalizedHeaders[key.toLowerCase()] = value;
        } else if (Array.isArray(value)) {
          normalizedHeaders[key.toLowerCase()] = value.join(', ');
        }
      }
      return {
        status: response.statusCode,
        headers: normalizedHeaders,
        body,
      };
    } catch (error) {
      if (controller.signal.aborted) {
        throw new HttpTimeoutError(req.url, req.timeoutMs);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface CompliantHttpClientOptions {
  transport?: HttpTransport;
  version?: string;
  repositoryUrl?: string;
  defaultTimeoutMs?: number;
}

/**
 * Unified outbound HTTP client enforcing project request etiquette:
 * honest custom User-Agent, zero Referer/spoofed headers, and MediaWiki maxlag=5.
 */
export class CompliantHttpClient {
  public readonly userAgent: string;
  private readonly transport: HttpTransport;
  private readonly defaultTimeoutMs: number;

  constructor(options?: CompliantHttpClientOptions) {
    this.transport = options?.transport ?? new UndiciHttpTransport();
    this.userAgent = buildHonestUserAgent(
      options?.version,
      options?.repositoryUrl,
    );
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 8_000;
  }

  public async get(
    url: string,
    options?: {
      accept?: string;
      timeoutMs?: number;
      extraHeaders?: Record<string, string>;
    },
  ): Promise<HttpResponse> {
    const headers: Record<string, string> = {
      'user-agent': this.userAgent,
      accept: options?.accept ?? 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      ...(options?.extraHeaders ?? {}),
    };

    assertCompliantHeaders(headers);

    return this.transport.request({
      url,
      method: 'GET',
      headers,
      timeoutMs: options?.timeoutMs ?? this.defaultTimeoutMs,
    });
  }

  /**
   * Builds and sends a polite MediaWiki API GET request, always enforcing
   * `format=json`, `formatversion=2`, and `maxlag=5`.
   */
  public async getMediaWikiApi(
    endpointUrl: string,
    params: Record<string, string | number | boolean>,
    options?: { timeoutMs?: number },
  ): Promise<HttpResponse> {
    const url = new URL(endpointUrl);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, String(value));
    }
    url.searchParams.set('format', 'json');
    url.searchParams.set('formatversion', '2');
    url.searchParams.set('maxlag', '5');

    return this.get(url.toString(), {
      accept: 'application/json',
      timeoutMs: options?.timeoutMs,
    });
  }
}
