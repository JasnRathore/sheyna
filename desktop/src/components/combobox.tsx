import { Check } from "lucide-react";
import { Popover } from "radix-ui";
import { useState, type ReactNode } from "react";
import { Stepper } from "@/components/stepper";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from "@/components/ui/command";
import { cn } from "@/lib/utils";

type Option = { id: string; name: string; group?: string };

type Props = {
  label: string; value: string; options: Option[]; onChange: (id: string) => void;
  disabled?: boolean; className?: string; wrapperClassName?: string; children: ReactNode;
  actions?: { label: string; icon: ReactNode; run: () => void }[];
};

/** A searchable picker. Left and Right on the closed trigger step through the options. */
export function Combobox({ label, value, options, onChange, disabled, className, wrapperClassName, children, actions }: Props) {
  const [open, setOpen] = useState(false);
  const pick = (run: () => void) => () => { setOpen(false); run(); };
  // Options with a group are shown under one heading per group, in first-seen order.
  const groups: { name: string; options: Option[] }[] = [];
  const byName = new Map<string, Option[]>();
  for (const option of options) {
    const name = option.group ?? "";
    let list = byName.get(name);
    if (list === undefined) {
      list = [];
      byName.set(name, list);
      groups.push({ name, options: list });
    }
    list.push(option);
  }
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      {/* Only the trigger: arrows typed in the search field must stay with its caret. */}
      <Stepper ids={options.map((o) => o.id)} value={value} disabled={disabled} onChange={onChange} className={wrapperClassName}>
        <Popover.Trigger role="combobox" aria-expanded={open} aria-label={label} title={label} disabled={disabled}
          className={cn("hover:bg-accent focus-visible:ring-ring/50 flex h-8 items-center justify-center gap-1 rounded-md px-2 text-sm outline-none focus-visible:ring-3 disabled:opacity-50", className)}>
          {children}
        </Popover.Trigger>
      </Stepper>
      <Popover.Portal>
        <Popover.Content side="top" align="start" sideOffset={4} className="bg-popover z-50 w-72 overflow-hidden rounded-md border shadow-xl">
          <Command defaultValue={value}>
            <CommandInput placeholder={"Search " + label.toLowerCase() + "s…"} />
            <CommandList>
              <CommandEmpty>Nothing found.</CommandEmpty>
              {groups.map((group, i) => (
                <CommandGroup key={group.name || i} heading={group.name || undefined}>
                  {group.options.map((o) => (
                    <CommandItem key={o.id} value={o.id} keywords={o.group ? [o.name, o.group] : [o.name]} onSelect={pick(() => o.id !== value && onChange(o.id))}>
                      <span className="truncate">{o.name}</span>
                      {o.id === value && <Check className="ml-auto size-4 shrink-0" />}
                    </CommandItem>
                  ))}
                </CommandGroup>
              ))}
            </CommandList>
            {/* Outside the list, so a search never hides the actions. */}
            {actions && (
              <>
                <CommandSeparator alwaysRender />
                <CommandGroup forceMount>
                  {actions.map((a) => <CommandItem key={a.label} forceMount value={"action:" + a.label} onSelect={pick(a.run)}>{a.icon}{a.label}</CommandItem>)}
                </CommandGroup>
              </>
            )}
          </Command>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
