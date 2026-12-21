import type { Env } from '../../../server/env';
import { createWorkspace } from '../../../server/handlers';

export const onRequestPost: PagesFunction<Env> = ({ request, env }) => createWorkspace(request, env);
