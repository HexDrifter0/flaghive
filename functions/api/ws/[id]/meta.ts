import type { Env } from '../../../../server/env';
import { putMeta } from '../../../../server/handlers';

export const onRequestPut: PagesFunction<Env, 'id'> = ({ request, env, params }) => putMeta(request, env, String(params.id));
