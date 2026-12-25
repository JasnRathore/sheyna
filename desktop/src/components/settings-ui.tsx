import { Switch } from "radix-ui";
import { useId, type ReactNode } from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/** Building blocks for Settings, at the same density as the sidebar. */

export function Page({ title, description, action, children }: { title: string; description: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
          <p className="text-muted-foreground">{description}</p>
        </div>
        {action && <div className="flex shrink-0 items-center gap-1.5">{action}</div>}
      </div>
      {children}
    </section>
  );
}

/** A titled surface whose rows are separated by hairlines. */
export function Group({ title, action, children }: { title?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      {(title || action) && (
        <div className="flex min-h-7 items-center justify-between gap-2 px-1">
          <h3 className="text-muted-foreground text-xs font-medium">{title}</h3>
          {action}
        </div>
      )}
      <div className="bg-card divide-border divide-y overflow-hidden rounded-xl border">{children}</div>
    </div>
  );
}

export function Row({ icon, title, meta, description, control, children }: {
  icon?: ReactNode; title: ReactNode; meta?: ReactNode; description?: ReactNode; control?: ReactNode; children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2.5 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex min-w-48 flex-1 items-center gap-2.5">
          {icon}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2">
              <span className="min-w-0 truncate font-medium">{title}</span>
              {meta}
            </div>
            {description && <div className="text-muted-foreground text-xs break-words">{description}</div>}
          </div>
        </div>
        {control && <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">{control}</div>}
      </div>
      {children}
    </div>
  );
}

export function ToggleRow({ label, description, checked, disabled, onChange }: {
  label: string; description: string; checked: boolean; disabled?: boolean; onChange: (next: boolean) => void;
}) {
  const id = useId();
  return (
    <label htmlFor={id} className={cn("hover:bg-accent/50 flex cursor-pointer items-center justify-between gap-4 px-4 py-3", disabled && "cursor-default opacity-60")}>
      <span className="min-w-0">
        <span className="block font-medium">{label}</span>
        <span className="text-muted-foreground block text-xs">{description}</span>
      </span>
      <Switch.Root id={id} checked={checked} disabled={disabled} onCheckedChange={onChange}
        className="data-[state=checked]:bg-brand bg-input focus-visible:ring-ring/50 h-5 w-9 shrink-0 rounded-full p-0.5 outline-none transition-colors focus-visible:ring-[3px]">
        <Switch.Thumb className="block size-4 bg-white rounded-full shadow-sm transition-transform data-[state=checked]:translate-x-4" />
      </Switch.Root>
    </label>
  );
}

/** A small coloured dot with a word, the way the sidebar marks live sessions. */
export function Status({ tone, children }: { tone: "ok" | "busy" | "error" | "warn" | "idle"; children: ReactNode }) {
  const dot = { ok: "bg-add", busy: "bg-brand animate-pulse", error: "bg-destructive", warn: "bg-warn", idle: "bg-muted-foreground/50" }[tone];
  return (
    <span className="text-muted-foreground inline-flex shrink-0 items-center gap-1 text-xs">
      <span className={cn("size-1.5 rounded-full", dot)} />
      {children}
    </span>
  );
}

export function Tag({ children }: { children: ReactNode }) {
  return <span className="bg-muted text-muted-foreground shrink-0 rounded px-1.5 py-0.5 text-[11px] leading-none">{children}</span>;
}

export function Notice({ notice }: { notice: { level: "ok" | "error" | "info"; text: string } | null }) {
  if (!notice) return null;
  return (
    <p role={notice.level === "error" ? "alert" : "status"} className={cn("bg-popover sticky bottom-2 z-10 rounded-lg border px-3 py-2 text-xs break-words shadow-sm", notice.level === "error" && "text-destructive")}>
      {notice.text}
    </p>
  );
}

export function Field({ className, onEnter, ...props }: React.ComponentProps<typeof Input> & { onEnter?: () => void }) {
  return (
    <Input {...props} className={cn("h-8 text-xs md:text-xs", className)}
      onKeyDown={onEnter ? (e) => { if (e.key === "Enter") onEnter(); } : props.onKeyDown} />
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="text-muted-foreground px-4 py-6 text-center text-xs">{children}</div>;
}
