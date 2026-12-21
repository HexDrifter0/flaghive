import type { Env } from '../../../../../server/env';
import { putNote } from '../../../../../server/handlers';

export const onRequestPut: PagesFunction<Env, 'id' | 'nid'> = ({ request, env, params }) =>
  putNote(request, env, String(params.id), String(params.nid));
