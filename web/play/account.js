// The browser's side of Fleet's account contract. Every call is same-origin with the HttpOnly
// session cookie; mutations add the synchronizer token from GET /auth/session. Nothing here
// stores a credential: the Place credential lives only in the caller's memory, and Boat tokens
// never reach the browser.

export const CSRF_HEADER = 'X-Fleet-CSRF';

export class AccountError extends Error {
  constructor(status, body) {
    super(body?.message || ({ 401: 'Sign in with boat to do that.', 403: 'Boat consent does not allow that.',
      409: 'That changed in another tab. Showing the current state.', 503: 'Boat is unavailable right now.' }[status] ??
      `Request failed (HTTP ${status})`));
    this.status = status;
    this.body = body;
  }
}

async function readJson(reply) {
  try { return await reply.json(); } catch { return null; }
}

// Normalize the session projection so the UI reads one shape.
function project(raw) {
  const s = raw ?? {};
  const caps = s.capabilities ?? s;
  const phase = { bound: 'starting', deleting: 'cleanup' }[s.phase] ?? s.phase ?? 'none';
  const missing = ['sandbox.read', 'desktop', 'exec', 'sandbox.create', 'sandbox.delete-own']
    .filter(scope => !s.scopes?.includes(scope));
  return {
    signedIn: s.signed_in ?? s.status === 'signed-in',
    principal: String(s.principal ?? ''),
    name: s.name ?? null,
    ship: s.ship ?? null,
    generation: s.generation ?? null,
    csrf: String(s.csrf ?? ''),
    capabilities: { attach: !!caps.attach, create: !!caps.create, control: !!caps.control },
    missing: s.missing ?? missing,
    place: s.place ?? null,
    binding: s.binding ?? { phase, provenance: s.provenance === 'owned' ? 'Owned' : 'Borrowed' },
    control: s.control ?? null,
    cleanup: typeof s.cleanup === 'string' ? { state: s.cleanup } : s.cleanup ?? null,
    grantEpoch: s.epoch ?? s.grantEpoch ?? null,
    notice: s.notice ?? null,
  };
}

export class Account {
  constructor() {
    this.state = project(null);
  }

  async refresh(signal) {
    const reply = await fetch('/auth/session', { cache: 'no-store', credentials: 'same-origin',
      mode: 'same-origin', redirect: 'error', signal });
    if (!reply.ok) throw new AccountError(reply.status, await readJson(reply));
    this.state = project(await readJson(reply));
    return this.state;
  }

  async send(method, path, body) {
    const reply = await fetch(path, {
      method, cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json', [CSRF_HEADER]: this.state.csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await readJson(reply);
    if (data?.session || typeof data?.signed_in === "boolean") this.state = project(data.session ?? data);
    if (!reply.ok) throw new AccountError(reply.status, data);
    return { status: reply.status, data: data ?? {} };
  }

  // A short-lived Fleet-only credential for the Place callback. The caller keeps it in memory.
  async placeCredential(device) {
    const { data } = await this.send('POST', '/auth/place-credential', device ? { device } : {});
    if (typeof data.credential !== 'string' || !data.credential) throw new AccountError(503, null);
    return data.credential;
  }

  async options(org) {
    const query = org ? '?org=' + encodeURIComponent(org) : '';
    const reply = await fetch('/boat/options' + query, { cache: 'no-store', credentials: 'same-origin',
      mode: 'same-origin', redirect: 'error' });
    const data = await readJson(reply);
    if (!reply.ok) throw new AccountError(reply.status, data);
    return data;
  }

  attach(org, sandboxId) { return this.send('POST', '/boat/attach', { org, id: sandboxId }); }
  create(org, environment) {
    return this.send('POST', '/boat/create', environment ? { org, environment } : { org });
  }
  grant(controller) { return this.send('POST', '/boat/control/grant', { controller }); }
  revoke(epoch) { return this.send('POST', '/boat/control/revoke', { input_epoch: epoch }); }
  input(packet) { return this.send('POST', '/boat/input', packet); }
  disconnect() { return this.send('POST', '/auth/boat/disconnect', {}); }
}
