/** Client for the gateway API (see worker/api.ts). */

export interface LiveStatus {
  day: string;
  dailyCap: number;
  spent: number;
  available: number;
  runReserve: number;
  visitorRunsLeft: number;
  liveRuns: boolean;
  resetsAt: number;
}

export interface LiveModel {
  key: string;
  id: string;
  label: string;
}

export interface StatusResponse {
  live: LiveStatus;
  models: LiveModel[];
}

export interface LiveRun {
  id: string;
  token: string;
  reserved: number;
  expiresAt: number;
}

/** Today's live-run allowance, or null when the gateway is unreachable (e.g. a static preview). */
export async function fetchStatus(signal?: AbortSignal): Promise<StatusResponse | null> {
  try {
    const init: RequestInit = { headers: { accept: "application/json" } };
    if (signal) init.signal = signal;
    const res = await fetch("/api/status", init);
    if (!res.ok) return null;
    return (await res.json()) as StatusResponse;
  } catch {
    return null;
  }
}

export async function startLiveRun(
  model: string,
  scenario: string,
): Promise<{ ok: true; run: LiveRun } | { ok: false; message: string }> {
  try {
    const res = await fetch("/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, scenario }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      run?: LiveRun;
      error?: { message?: string };
    };
    if (res.ok && body.run) return { ok: true, run: body.run };
    return {
      ok: false,
      message: body.error?.message ?? `The live run could not start (HTTP ${res.status}).`,
    };
  } catch {
    return { ok: false, message: "The live run could not start: the server is unreachable." };
  }
}

export function finishLiveRun(run: LiveRun): void {
  fetch(`/api/runs/${run.id}/finish`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${run.token}` },
    body: "{}",
    keepalive: true,
  }).catch(() => undefined);
}
