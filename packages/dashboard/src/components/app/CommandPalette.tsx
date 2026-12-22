import { Dialog as DialogPrimitive } from "radix-ui";
import { BookOpen, Bot, CreditCard, FileText, Inbox, LayoutDashboard, LogOut, Mail, Plus, Search, UserRound } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMatch, useNavigate } from "react-router";
import { useForms } from "../../lib/queries";
import { DOCS, siteUrl } from "../../lib/site";
import { cn, isTyping } from "../../lib/utils";

interface Command {
  id: string;
  group: string;
  label: string;
  icon: ReactNode;
  shortcut?: string;
  keywords?: string;
  run: () => void;
}

/**
 * Global keyboard shortcuts (APP-FEEL §4): Ctrl/⌘ K palette, Ctrl/⌘ \\ sidebar, C new form, G then D/F/E/S, / search.
 * Ignored while typing in a field or when a modifier other than Ctrl/⌘+K is held.
 */
export function useShortcuts({ onPalette, onToggleSidebar, disabled }: { onPalette: () => void; onToggleSidebar?: () => void; disabled?: boolean }) {
  const navigate = useNavigate();
  const pendingG = useRef<number | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onPalette();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "\\" && onToggleSidebar) {
        e.preventDefault();
        onToggleSidebar();
        return;
      }
      if (disabled || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || document.querySelector("[role=dialog]")) return;
      const k = e.key.toLowerCase();
      if (pendingG.current !== null) {
        window.clearTimeout(pendingG.current);
        pendingG.current = null;
        const to = { d: "/", f: "/forms", e: "/account/emails", s: "/account/profile" }[k];
        if (to) {
          e.preventDefault();
          navigate(to);
        }
        return;
      }
      if (k === "g") {
        pendingG.current = window.setTimeout(() => (pendingG.current = null), 1200);
      } else if (k === "c") {
        e.preventDefault();
        navigate("/forms?new=1");
      } else if (e.key === "/") {
        const search = document.querySelector<HTMLInputElement>("[data-shortcut-search]");
        e.preventDefault();
        if (search) search.focus();
        else onPalette();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate, onPalette, onToggleSidebar, disabled]);
}

function Kbd({ children }: { children: ReactNode }) {
  // Keyboard hints mean nothing on touch screens.
  return <kbd className="rounded-[4px] border border-graphite bg-white/[0.03] px-1.5 py-px font-sans text-xs text-fog pointer-coarse:hidden">{children}</kbd>;
}

export function CommandPalette({ open, onOpenChange, onSignOut }: { open: boolean; onOpenChange: (o: boolean) => void; onSignOut: () => void }) {
  const navigate = useNavigate();
  const forms = useForms();
  const formMatch = useMatch("/forms/:id/*");
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
    }
  }, [open]);

  const commands = useMemo<Command[]>(() => {
    const go = (to: string) => () => navigate(to);
    const current = formMatch?.params.id ?? forms.data?.forms[0]?.id;
    const list: Command[] = [
      { id: "new", group: "Actions", label: "New form", icon: <Plus />, shortcut: "C", keywords: "create add", run: go("/forms?new=1") },
      { id: "dash", group: "Go to", label: "Dashboard", icon: <LayoutDashboard />, shortcut: "G D", keywords: "home", run: go("/") },
      { id: "forms", group: "Go to", label: "Forms", icon: <FileText />, shortcut: "G F", run: go("/forms") },
    ];
    if (current) list.push({ id: "subs", group: "Go to", label: "Submissions", icon: <Inbox />, keywords: "inbox spam messages", run: go(`/forms/${current}/submissions`) });
    list.push(
      { id: "emails", group: "Go to", label: "Linked emails", icon: <Mail />, shortcut: "G E", keywords: "recipients", run: go("/account/emails") },
      { id: "settings", group: "Go to", label: "Account", icon: <UserRound />, shortcut: "G S", keywords: "profile settings", run: go("/account/profile") },
      { id: "mcp", group: "Go to", label: "MCP server", icon: <Bot />, keywords: "ai assistant claude codex cursor connect", run: go("/ai") },
      { id: "billing", group: "Go to", label: "Billing & usage", icon: <CreditCard />, keywords: "plan usage", run: go("/account/billing") },
    );
    for (const f of forms.data?.forms ?? []) {
      list.push({ id: `form-${f.id}`, group: "Forms", label: f.name, icon: <FileText />, keywords: "form open", run: go(`/forms/${f.id}/setup`) });
    }
    list.push(
      { id: "docs", group: "Help", label: "Documentation", icon: <BookOpen />, keywords: "help guide", run: () => window.location.assign(siteUrl(DOCS.home)) },
      { id: "signout", group: "Account", label: "Sign out", icon: <LogOut />, keywords: "logout", run: onSignOut },
    );
    return list;
  }, [navigate, forms.data, formMatch?.params.id, onSignOut]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter((c) => `${c.label} ${c.keywords ?? ""} ${c.group}`.toLowerCase().includes(q));
  }, [commands, query]);

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const run = (c: Command | undefined) => {
    if (!c) return;
    onOpenChange(false);
    c.run();
  };

  const groups: { name: string; items: { c: Command; i: number }[] }[] = [];
  filtered.forEach((c, i) => {
    const g = groups.find((x) => x.name === c.group);
    if (g) g.items.push({ c, i });
    else groups.push({ name: c.group, items: [{ c, i }] });
  });

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <DialogPrimitive.Content
          className={cn(
            "fixed top-[12dvh] left-1/2 z-50 flex max-h-[70dvh] w-[calc(100%-1.5rem)] max-w-[720px] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-obsidian shadow-[0_8px_24px_rgb(0_0_0/0.5)] focus:outline-none",
            // Phones: pin under the status bar and leave room for the keyboard.
            "pointer-coarse:top-[max(0.75rem,env(safe-area-inset-top))] pointer-coarse:max-h-[min(70dvh,calc(100dvh-2rem))]",
          )}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((a) => Math.min(filtered.length - 1, a + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => Math.max(0, a - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              run(filtered[active]);
            }
          }}
        >
          <DialogPrimitive.Title className="sr-only">Command menu</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">Type to filter. Use the arrow keys and Enter to run a command.</DialogPrimitive.Description>
          {/* px-5 = list p-2 + row px-3, so the search icon and placeholder sit on the result icon / label columns. */}
          <div className="flex items-center gap-3 border-b border-white/[0.06] px-5">
            <Search className="size-4 shrink-0 text-fog" aria-hidden="true" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Type a command or search forms…"
              enterKeyHint="go"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className="h-14 w-full min-w-0 bg-transparent text-[15px] text-paper placeholder:text-ash focus:outline-none"
              role="combobox"
              aria-expanded="true"
              aria-controls="cmd-list"
              aria-activedescendant={filtered[active] ? `cmd-${filtered[active]!.id}` : undefined}
              aria-label="Search commands"
            />
            <Kbd>Esc</Kbd>
          </div>
          <div ref={listRef} id="cmd-list" role="listbox" aria-label="Commands" className="overflow-y-auto overscroll-contain p-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))]">
            {filtered.length === 0 && <p className="px-3 py-6 text-center text-sm text-fog">No results.</p>}
            {groups.map((g) => (
              <div key={g.name} role="group" aria-label={g.name} className="mb-1">
                <p className="px-3 pt-2 pb-1 text-xs font-[510] text-ash">{g.name}</p>
                {g.items.map(({ c, i }) => (
                  <div
                    key={c.id}
                    id={`cmd-${c.id}`}
                    data-index={i}
                    role="option"
                    aria-selected={i === active}
                    onMouseMove={() => setActive(i)}
                    onClick={() => run(c)}
                    className={cn(
                      "flex h-11 cursor-default items-center gap-3 rounded-[8px] px-3 text-sm [&_svg]:size-4",
                      i === active ? "bg-white/[0.06] text-paper [&_svg]:text-mist" : "text-mist [&_svg]:text-fog",
                    )}
                  >
                    {c.icon}
                    <span className="min-w-0 flex-1 truncate">{c.label}</span>
                    {c.shortcut && (
                      <span className="flex gap-1">
                        {c.shortcut.split(" ").map((k) => (
                          <Kbd key={k}>{k}</Kbd>
                        ))}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
