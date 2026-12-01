import { type ApiRequest, type ApiResponse, ok } from '../shared/http';
import { ensureUser } from '../shared/users';

/** GET /me */
export async function getMe(req: ApiRequest): Promise<ApiResponse> {
  return ok(await ensureUser(req.caller));
}
