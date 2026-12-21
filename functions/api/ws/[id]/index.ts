import type { Env } from '../../../../server/env';
import { closeWorkspace } from '../../../../server/handlers';

export const onRequestDelete: PagesFunction<Env, 'id'> = ({ request, env, params }) => closeWorkspace(request, env, String(params.id));
