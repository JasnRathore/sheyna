import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { ProviderKind, ProviderProfile } from "@/bridge";

const DEFAULT_NAMES: Record<ProviderKind, string> = {
  sarvam: "sarvam",
  "openai-compatible": "custom",
};

type Props = {
  open?: boolean;
  close: () => void;
  request?: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
};

/** Adds a saved provider profile; the CLI validates it against the provider's /models endpoint. */
export function AddProvider({ open = false, close, request }: Props) {
  const [kind, setKind] = useState<ProviderKind>("sarvam");
  const [name, setName] = useState(DEFAULT_NAMES.sarvam);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setKind("sarvam");
    setName(DEFAULT_NAMES.sarvam);
    setBaseUrl("");
    setApiKey("");
    setError(null);
    setSaving(false);
  }, [open]);

  const validName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(name) && name.toLowerCase() !== "default";
  const needsKey = kind === "sarvam" && apiKey.trim().length === 0;
  const canSubmit = validName && !needsKey && !saving;

  const changeKind = (next: ProviderKind) => {
    setKind(next);
    setName((current) => !current || current === DEFAULT_NAMES[kind] ? DEFAULT_NAMES[next] : current);
    setError(null);
  };

  const submit = async () => {
    if (!canSubmit) return;
    if (!request) {
      setError("No running session is available.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await request<{ provider: ProviderProfile; providers: string[] }>("saveProvider", {
        name,
        kind,
        baseUrl: kind === "sarvam" ? "" : baseUrl.trim(),
        apiKey: apiKey.trim(),
      });
      setApiKey("");
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !saving && close()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add provider</DialogTitle>
          <DialogDescription>
            Name it with letters, digits, ".", "_" or "-". The key is verified against the provider before saving.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">Provider type</span>
            <Select value={kind} onValueChange={(value) => changeKind(value as ProviderKind)}>
              <SelectTrigger aria-label="Provider type" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="sarvam">Sarvam AI</SelectItem>
                <SelectItem value="openai-compatible">OpenAI-compatible</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">Profile name</span>
            <Input autoFocus aria-label="Profile name" placeholder={DEFAULT_NAMES[kind]} maxLength={32} value={name}
              onChange={(e) => { setName(e.target.value); setError(null); }} onKeyDown={(e) => e.key === "Enter" && void submit()} />
            {!validName && name.length > 0 && (
              <span className="text-destructive text-[11px]">Use letters, digits, ".", "_" or "-" (max 32, not "default").</span>
            )}
          </label>
          {kind === "openai-compatible" && (
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Base URL (optional)</span>
              <Input aria-label="Base URL" placeholder="https://api.openai.com/v1" value={baseUrl}
                onChange={(e) => { setBaseUrl(e.target.value); setError(null); }} onKeyDown={(e) => e.key === "Enter" && void submit()} />
              <span className="text-muted-foreground text-[11px]">Leave empty to use the default endpoint.</span>
            </label>
          )}
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">
              API key{kind === "sarvam" ? " (get one at dashboard.sarvam.ai)" : " (optional for local servers)"}
            </span>
            <Input type="password" aria-label="API key" placeholder={kind === "sarvam" ? "sk_..." : "Optional API key"} value={apiKey}
              onChange={(e) => { setApiKey(e.target.value); setError(null); }} onKeyDown={(e) => e.key === "Enter" && void submit()} />
          </label>
          {error && <p className="text-destructive text-xs whitespace-pre-wrap">{error}</p>}
          <Button disabled={!canSubmit} onClick={() => void submit()}>{saving ? "Saving…" : "Add provider"}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
