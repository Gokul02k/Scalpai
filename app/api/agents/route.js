import { isAdmin, adminRequired } from '../../lib/adminAuth';
import { agentsState, agentsStart, agentsStop } from '../../lib/agentsClient';
import { cleanAgentSettings, unreachableState } from '../../lib/agentsView';

export const dynamic = 'force-dynamic';

/** What the agents are doing right now, or that their server is not running. */
export async function GET() {
  const res = await agentsState();
  if (!res || res.status !== 200) return Response.json(unreachableState());
  return Response.json({ reachable: true, ...res.body });
}

/**
 * Start or stop the agents.
 *
 * Owner-only, like the other switches that change shared state: starting
 * spends Claude API credit for as long as the loop runs. The Claude key stays
 * on the agents server; nothing here sends or receives one.
 */
export async function POST(request) {
  if (!isAdmin(request)) return adminRequired();

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Body must be JSON' }, { status: 400 });
  }

  let res;
  if (body?.action === 'start') {
    res = await agentsStart(cleanAgentSettings(body.settings));
  } else if (body?.action === 'stop') {
    res = await agentsStop();
  } else {
    return Response.json({ error: 'action must be "start" or "stop"' }, { status: 400 });
  }

  if (!res) return Response.json(unreachableState(), { status: 503 });
  if (res.status !== 200) {
    return Response.json(
      { reachable: true, error: res.body?.error || 'The agents server refused the request', needsKey: !!res.body?.needsKey },
      { status: res.status }
    );
  }
  return Response.json({ reachable: true, ...res.body });
}
