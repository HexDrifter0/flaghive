import type { Env } from '../../../../server/env';
import { sync } from '../../../../server/handlers';

export const onRequestGet: PagesFunction<Env, 'id'> = ({ request, env, params }) => sync(request, env, String(params.id));
