import type { Caller } from './access';

export interface ApiRequest {
  caller: Caller;
  method: string;
  path: string;
  /** Path parameters from the matched route pattern. */
  params: Record<string, string>;
  query: Record<string, string | undefined>;
  /** Parsed JSON body (undefined when there was none). */
  body: unknown;
}

export interface ApiResponse {
  status: number;
  body?: unknown;
}

export type RouteHandler = (req: ApiRequest) => Promise<ApiResponse>;

export const ok = (body: unknown, status = 200): ApiResponse => ({ status, body });
export const created = (body: unknown): ApiResponse => ({ status: 201, body });
export const noContent = (): ApiResponse => ({ status: 204 });
