import "./web-transport";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import "./index.css";

function WebGate() {
  const [paired, setPaired] = useState<boolean | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const pair = async (raw: string): Promise<boolean> => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/remote/pair", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: raw, name: "Desktop browser" }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        setError(typeof body?.error === "string" ? body.error : "That pairing code is invalid or expired.");
        return false;
      }
      setPaired(true);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch("/remote/session", { credentials: "same-origin" });
        const data = res.ok ? ((await res.json()) as { paired?: boolean }) : null;
        if (!alive) return;
        if (data?.paired === true) {
          setPaired(true);
          return;
        }
        const query = new URLSearchParams(location.search);
        const queryCode = query.get("pair") ?? "";
        if (queryCode.length > 0) {
          const ok = await pair(queryCode);
          if (ok) history.replaceState(null, "", location.pathname);
          else setPaired(false);
          return;
        }
        setPaired(false);
      } catch {
        if (alive) setPaired(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  if (paired === null) {
    return <div className="bg-background text-muted-foreground flex h-full items-center justify-center text-sm">Connecting…</div>;
  }
  if (paired) return <App />;
  return (
    <div className="bg-background text-foreground flex h-full items-center justify-center p-6">
      <div className="bg-card w-full max-w-sm rounded-xl border p-6 shadow-lg">
        <img src="/sheyna.png" alt="sheyna" className="mx-auto mb-3 size-14 select-none" draggable={false} />
        <h1 className="text-center text-lg font-semibold">Connect to sheyna</h1>
        <p className="text-muted-foreground mt-1 text-center text-xs">
          Enter the pairing code shown by <span className="font-mono">sheyna remote on</span> or <span className="font-mono">sheyna remote pair</span>.
        </p>
        <form
          className="mt-4 flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (code.trim().length > 0) void pair(code.trim());
          }}
        >
          <Input
            autoFocus
            value={code}
            onChange={(event) => {
              setCode(event.target.value.toUpperCase());
              setError("");
            }}
            placeholder="ABCD-EFGH"
            aria-label="Pairing code"
            className="text-center font-mono text-base tracking-widest"
          />
          <Button type="submit" disabled={busy || code.trim().length === 0}>
            {busy ? "Pairing…" : "Pair device"}
          </Button>
        </form>
        {error && <p className="text-destructive mt-3 text-center text-xs whitespace-pre-wrap">{error}</p>}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WebGate />
  </StrictMode>,
);
