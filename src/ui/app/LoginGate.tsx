import { useEffect, useState, type FormEvent, type ReactNode } from "react";

/**
 * Token login for a server started with `ANIMA_API_TOKEN`.
 *
 * The SPA cannot put an `Authorization` header on `EventSource`, so it exchanges the token at
 * `POST /api/login` for an `HttpOnly; SameSite=Strict` cookie; every later `/api/*` call, SSE
 * streams included, carries that cookie. `/api/health` is exempt from the token, so this probe
 * also says whether a login is needed at all — an unconfigured loopback server renders the app
 * unchanged.
 */
export function LoginGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<"probing" | "login" | "ready">("probing");
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    fetch("/api/health")
      .then((r) => r.json() as Promise<{ authRequired?: boolean }>)
      .then((body) => { if (live) setState(body.authRequired ? "login" : "ready"); })
      .catch(() => { if (live) setState("ready"); });
    return () => { live = false; };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (response.ok) {
        setToken("");
        setState("ready");
      } else {
        setError(response.status === 401 ? "That token was refused." : `Login failed (${response.status}).`);
      }
    } catch {
      setError("Could not reach the server.");
    } finally {
      setBusy(false);
    }
  }

  if (state === "ready") return <>{children}</>;
  if (state === "probing") return <div className="p-4 text-neutral-400">Loading…</div>;

  return (
    <form onSubmit={submit} className="p-6 flex flex-col gap-3 max-w-sm text-neutral-200">
      <h1 className="text-base tracking-wider">ANIMA — token required</h1>
      <p className="text-xs text-neutral-400">
        This server requires the operator&apos;s API token. It is kept only in an HttpOnly session cookie.
      </p>
      <input
        type="password"
        value={token}
        onChange={(event) => setToken(event.target.value)}
        placeholder="ANIMA_API_TOKEN"
        autoComplete="current-password"
        autoFocus
        className="bg-neutral-900 border border-neutral-700 rounded px-2.5 py-1.5 text-sm outline-none focus:border-indigo-600"
      />
      <button
        type="submit"
        disabled={busy || token.length === 0}
        className="bg-neutral-800 border border-neutral-700 rounded px-3 py-1.5 text-sm disabled:opacity-50"
      >
        {busy ? "Checking…" : "Unlock"}
      </button>
      {error ? <p className="text-xs text-red-400">{error}</p> : null}
    </form>
  );
}
