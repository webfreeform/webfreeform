import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Mark } from "./Logo";
import {
  ArrowRight,
  BookOpen,
  Bot,
  Building2,
  ChevronDown,
  ChevronRight,
  EllipsisVertical,
  CreditCard,
  FileText,
  Flag,
  LayoutDashboard,
  LifeBuoy,
  List,
  LogOut,
  Mail,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  ScrollText,
  Search,
  Shield,
  Sparkles,
  UserRound,
  Users,
  X,
} from "lucide-react";
import { type ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useMatch, useNavigate } from "react-router";
import { toast } from "sonner";
import { api, errorMessage, type MeData } from "../../lib/api";
import { authClient } from "../../lib/auth-client";
import { qk, useForms, useMe, usePrefetchForm } from "../../lib/queries";
import { DOCS, siteUrl } from "../../lib/site";
import { cn, fmtNumber } from "../../lib/utils";
import { usageState } from "../../lib/usage";
import { canManage, ROLE_LABEL, useSwitchWorkspace } from "../../lib/workspace";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle } from "../ui/sheet";
import { Skeleton } from "../ui/skeleton";
import { Tooltip } from "../ui/tooltip";
import { CommandPalette, useShortcuts } from "./CommandPalette";
import { FORM_SECTIONS } from "./PillNav";
import { ShellContext } from "./shell";

const LS_COLLAPSED = "wff.sidebar.collapsed";
const LS_TREE_ROWS = "wff.sidebar.formRows";

function useLocalState<T>(key: string, initial: T) {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(v));
    } catch {
      /* private mode */
    }
  }, [key, v]);
  return [v, setV] as const;
}

const WORKSPACE = [
  { to: "/account/emails", label: "Linked emails", icon: Mail, admin: true },
  { to: "/account/team", label: "Team", icon: Users, admin: false },
  { to: "/account/profile", label: "My account", icon: UserRound, admin: false },
  { to: "/account/billing", label: "Billing & usage", icon: CreditCard, admin: false },
] as const;

/** Workspace links this user's role can use (members don't manage linked emails). */
const workspaceLinks = (me: MeData): { to: string; label: string; icon: typeof Mail }[] => [
  ...WORKSPACE.filter((w) => !w.admin || canManage(me)),
  // The person who runs this instance (users.role = 'admin'), not a team admin.
  ...(me.user.siteAdmin ? [{ to: "/admin/users", label: "Users", icon: Shield }] : []),
];

/** Team workspaces: the current one first, then the others this user belongs to. */
function workspaceChoices(me: MeData) {
  return [{ ownerId: me.workspace.ownerId, name: me.workspace.name, role: me.workspace.role }, ...me.workspace.others];
}

/** Menu entries to switch workspace (only rendered when the user belongs to a team). */
function WorkspaceMenuItems({ me }: { me: MeData }) {
  const switchTo = useSwitchWorkspace();
  if (me.workspace.others.length === 0) return null;
  return (
    <>
      <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
      {workspaceChoices(me).map((w) => (
        <DropdownMenuCheckboxItem
          key={w.ownerId}
          checked={w.ownerId === me.workspace.ownerId}
          onSelect={() => {
            if (w.ownerId !== me.workspace.ownerId) switchTo(w.ownerId, me.user.id);
          }}
        >
          <span className="min-w-0 flex-1 truncate" dir="auto">
            {w.name}
          </span>
          <span className="ml-2 shrink-0 text-[12px] text-fog">{ROLE_LABEL[w.role]}</span>
        </DropdownMenuCheckboxItem>
      ))}
      <DropdownMenuSeparator />
    </>
  );
}

/**
 * Workspace switcher under the brand row. Only shown to people in a team: everyone else has one workspace and
 * never sees it. Shows where the dashboard is acting and the user's role there.
 */
function WorkspaceSwitcher({ me }: { me: MeData }) {
  if (me.workspace.others.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(row(false), "mt-2 border border-white/[0.07] bg-white/[0.02] text-left text-mist hover:text-paper")}
          aria-label={`Workspace: ${me.workspace.name}, ${ROLE_LABEL[me.workspace.role]}. Switch workspace`}
        >
          <Building2 className="size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate" dir="auto">
            {me.workspace.name}
          </span>
          <span className="shrink-0 text-[12px] text-fog">{ROLE_LABEL[me.workspace.role]}</span>
          <ChevronDown className="size-3.5 shrink-0 text-ash" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[var(--radix-dropdown-menu-trigger-width)] min-w-56">
        <WorkspaceMenuItems me={me} />
        <DropdownMenuItem asChild>
          <Link to="/account/team">
            <Users aria-hidden="true" /> Team settings
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * APP-FEEL §2 / grid audit §1.3: 32px rows (44 on touch layouts), 8px radius, 13.5/510. Icon column at 16-32,
 * labels at 40 (8 + 16 + 8); sub-rows run full width with their label on the same 40px column. Faint hover,
 * press feedback on pointer-down, stronger active fill.
 */
const row = (active: boolean) =>
  cn(
    "flex h-8 w-full items-center gap-2 rounded-[8px] px-2 text-[13.5px] font-[510] transition-colors duration-150 max-lg:h-11",
    "focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-soft-lime",
    active ? "bg-white/[0.06] text-paper" : "text-fog hover:bg-white/[0.03] hover:text-mist active:bg-white/[0.05]",
  );

/** Static section label (FORMS / WORKSPACE): small caps, optional count pill and an action on the right. */
function SectionLabel({ label, count, action }: { label: string; count?: number; action?: ReactNode }) {
  return (
    <div className="flex h-7 items-center gap-1.5 px-2 max-lg:h-9">
      <span className="text-[11px] font-[590] tracking-[0.08em] text-ash uppercase">{label}</span>
      {count !== undefined && (
        <span className="rounded-[4px] bg-white/[0.06] px-1.5 text-[11px] leading-4 font-[510] text-fog tabular-nums">{count}</span>
      )}
      {action && <span className="ml-auto flex">{action}</span>}
    </div>
  );
}

/**
 * Up to five forms. The open form expands in place into its four sections (indented under its name, the
 * current one marked); the others stay collapsed and open the form's Setup. The open form is always listed,
 * even when it is not among the first five. Then a "View all forms" button.
 */
function FormsList({ onNavigate }: { onNavigate?: () => void }) {
  const forms = useForms();
  const me = useMe();
  // Members don't get the admin-only sections (Settings, Integrations).
  const sections = FORM_SECTIONS.filter((t) => !me.data || canManage(me.data) || (t.to !== "settings" && t.to !== "integrations"));
  const match = useMatch("/forms/:id/*");
  const activeId = match?.params.id;
  const section = match?.params["*"]?.split("/")[0] || "setup";
  const prefetch = usePrefetchForm();
  const all = forms.data?.forms ?? [];
  const first = all.slice(0, 5);
  const current = activeId ? all.find((f) => f.id === activeId) : undefined;
  const list = current && !first.includes(current) ? [...first.slice(0, 4), current] : first;
  const [skeletonRows, setSkeletonRows] = useLocalState(LS_TREE_ROWS, 3);
  useEffect(() => {
    if (forms.data) setSkeletonRows(Math.max(1, Math.min(5, forms.data.forms.length)));
  }, [forms.data, setSkeletonRows]);

  return (
    <ul className="space-y-0.5">
      {/* Loading: skeleton rows at the real row size, as many as last time, so nothing below moves (shift audit P1-1b). */}
      {forms.isLoading &&
        Array.from({ length: skeletonRows }, (_, i) => (
          <li key={i}>
            <div className="flex h-8 items-center gap-2 px-2 max-lg:h-11" aria-hidden="true">
              <List className="size-4 shrink-0 text-ash" />
              <Skeleton className="h-3.5" style={{ width: `${[70, 55, 62, 48, 58][i % 5]}%` }} />
            </div>
          </li>
        ))}
      {list.map((f) => {
        const open = f.id === activeId;
        const Chevron = open ? ChevronDown : ChevronRight;
        return (
          <li key={f.id}>
            <Link
              to={`/forms/${f.id}/setup`}
              onClick={onNavigate}
              onPointerEnter={() => prefetch(f.id)}
              onFocus={() => prefetch(f.id)}
              aria-expanded={open}
              className={cn(row(false), open && "text-paper")}
            >
              <List className="size-4 shrink-0" aria-hidden="true" />
              <span dir="auto" title={f.name} className="min-w-0 flex-1 truncate">
                {f.name}
              </span>
              {f.status !== "active" && (
                <span
                  className={cn("size-1.5 shrink-0 rounded-full", f.status === "paused" ? "bg-soft-amber" : "bg-soft-red")}
                  role="img"
                  aria-label={f.status === "paused" ? "Paused" : "Blocked"}
                />
              )}
              <Chevron className={cn("size-3.5 shrink-0", open ? "text-mist" : "text-ash")} aria-hidden="true" />
            </Link>
            {open && (
              <ul aria-label={`${f.name} sections`} className="mt-0.5 ml-[15px] space-y-0.5 border-l border-white/[0.08] pl-2">
                {sections.map(({ to, label, icon: Icon }) => {
                  const here = section === to;
                  return (
                    <li key={to}>
                      <Link to={`/forms/${f.id}/${to}`} onClick={onNavigate} aria-current={here ? "page" : undefined} className={cn(row(here), "h-7 text-[13px]")}>
                        <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                        {label}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        );
      })}
      {forms.data && list.length === 0 && <li className="px-2 py-1.5 text-[12.5px] text-ash">No forms yet</li>}
      <li className="pt-1">
        <NavLink
          to="/forms"
          end
          onClick={onNavigate}
          className={({ isActive }) =>
            cn(
              "flex h-8 w-full items-center gap-2 rounded-[8px] border border-white/[0.07] px-2 text-[13px] font-[510] transition-colors duration-150 max-lg:h-11",
              "focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-soft-lime",
              isActive ? "bg-white/[0.06] text-paper" : "bg-white/[0.02] text-fog hover:bg-white/[0.04] hover:text-mist",
            )
          }
        >
          <List className="size-4" aria-hidden="true" />
          View all forms
          <ArrowRight className="ml-auto size-3.5" aria-hidden="true" />
        </NavLink>
      </li>
    </ul>
  );
}

function AccountMenuItems({ onSignOut, signingOut }: { onSignOut: () => void; signingOut: boolean }) {
  const navigate = useNavigate();
  return (
    <>
      <DropdownMenuItem onSelect={() => navigate("/account/profile")}>
        <UserRound aria-hidden="true" /> Account <DropdownMenuShortcut>G then S</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => navigate("/account/emails")}>
        <Mail aria-hidden="true" /> Linked emails <DropdownMenuShortcut>G then E</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuItem asChild>
        <a href={siteUrl(DOCS.home)}>
          <BookOpen aria-hidden="true" /> Documentation
        </a>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={onSignOut} disabled={signingOut}>
        <LogOut aria-hidden="true" /> Sign out
      </DropdownMenuItem>
    </>
  );
}

const initialsOf = (me: MeData) =>
  (me.user.name?.trim() || me.user.email)
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join("");

/** The user's Google profile picture, or their initials when there is none or it fails to load. */
function UserAvatar({ me, className }: { me: MeData; className: string }) {
  const [failed, setFailed] = useState(false);
  const base = cn("flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-graphite text-xs font-[590] text-mist", className);
  if (me.user.image && !failed) {
    return (
      <span className={base}>
        <img src={me.user.image} alt="" referrerPolicy="no-referrer" className="size-full object-cover" onError={() => setFailed(true)} />
      </span>
    );
  }
  return <span className={base}>{initialsOf(me)}</span>;
}

/** Top-left workspace button: logo glyph + product name + chevron. Opens the account menu (spec A user menu). */
function WorkspaceButton({ me, onSignOut, signingOut, compact }: { me: MeData; onSignOut: () => void; signingOut: boolean; compact?: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            "pressable flex h-8 min-w-0 items-center gap-1.5 rounded-[8px] pr-1 pl-1 text-sm font-[590] tracking-[-0.012em] text-paper hover:bg-white/[0.04] focus-visible:outline-2 focus-visible:outline-soft-lime max-lg:h-11",
            compact ? "w-8 justify-center px-0" : "flex-1",
          )}
          aria-label={`Account menu, signed in as ${me.user.email}`}
        >
          <Mark className="h-[13px] w-auto shrink-0" />
          {!compact && (
            <>
              <span className="min-w-0 truncate">WebfreeForm</span>
              <ChevronDown className="-ml-0.5 size-3 shrink-0 text-fog" aria-hidden="true" />
            </>
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <div className="flex items-center gap-2.5 px-2.5 py-2">
          <UserAvatar me={me} className="size-7" />
          <div className="min-w-0 flex-1">
            {me.user.name && <p className="truncate text-sm text-paper">{me.user.name}</p>}
            <p className="text-[12.5px] text-fog [overflow-wrap:anywhere]">{me.user.email}</p>
          </div>
          <span className="shrink-0 rounded-[4px] bg-white/5 px-1.5 py-0.5 text-xs text-fog">{me.plan.name}</span>
        </div>
        <DropdownMenuSeparator />
        <WorkspaceMenuItems me={me} />
        <AccountMenuItems onSignOut={onSignOut} signingOut={signingOut} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function HelpMenu({ onWhatsNew, variant = "icon" }: { onWhatsNew: () => void; variant?: "icon" | "row" }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [tip, setTip] = useState(false);
  // Focus returns to the trigger when the menu closes; that must not reopen the tooltip (motion audit P2-10).
  const suppressTip = useRef(false);
  return (
    <DropdownMenu
      open={menuOpen}
      onOpenChange={(o) => {
        setMenuOpen(o);
        setTip(false);
        if (!o) suppressTip.current = true;
      }}
    >
      {variant === "row" ? (
        <DropdownMenuTrigger asChild>
          <button type="button" className={cn(row(menuOpen), "text-left")}>
            <LifeBuoy className="size-4" aria-hidden="true" />
            Help & support
            <ChevronRight className="ml-auto size-3.5 text-ash" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
      ) : (
        <Tooltip
          content="Help & support"
          side="top"
          open={tip && !menuOpen}
          onOpenChange={(o) => {
            if (o && suppressTip.current) return;
            setTip(o);
          }}
        >
          <DropdownMenuTrigger asChild>
            <Button
              variant="secondary"
              size="iconRound"
              className="ml-0.5 pointer-coarse:-ml-1"
              aria-label="Help & support"
              onPointerLeave={() => (suppressTip.current = false)}
              onBlur={() => (suppressTip.current = false)}
            >
              <LifeBuoy aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
        </Tooltip>
      )}
      <DropdownMenuContent side="top" align="start" className="w-60">
        <DropdownMenuItem asChild>
          <a href={siteUrl(DOCS.home)}>
            <BookOpen aria-hidden="true" /> Documentation
          </a>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <a href={siteUrl("/contact")}>
            <MessageSquare aria-hidden="true" /> Contact
          </a>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <a href={siteUrl("/report")}>
            <Flag aria-hidden="true" /> Report abuse
          </a>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onWhatsNew}>
          <Sparkles aria-hidden="true" /> What&apos;s new
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Language</DropdownMenuLabel>
        <DropdownMenuCheckboxItem checked onSelect={(e) => e.preventDefault()}>
          English
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <a href={siteUrl("/legal/privacy")}>
            <Shield aria-hidden="true" /> Privacy
          </a>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <a href={siteUrl("/legal/terms")}>
            <ScrollText aria-hidden="true" /> Terms
          </a>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** "This month" usage: submissions against the plan limit, colour-coded like Billing. Opens Billing & usage. */
function UsageCard({ me, onNavigate }: { me: MeData; onNavigate?: () => void }) {
  const limit = me.plan.monthlySubmissions;
  const used = me.usage.submissions;
  const u = usageState(used, limit);
  return (
    <Link
      to="/account/billing"
      onClick={onNavigate}
      aria-label={`This month: ${fmtNumber(used)}${limit ? ` of ${fmtNumber(limit)}` : ""} submissions used`}
      className="block rounded-[10px] border border-white/[0.07] bg-carbon px-3 py-2.5 transition-colors duration-150 hover:border-white/[0.12] focus-visible:outline-2 focus-visible:outline-soft-lime [@media(max-height:700px)]:hidden"
    >
      <span className="flex items-baseline justify-between text-[12.5px] text-fog">
        This month
        <span className="tabular-nums">
          <span className="font-[590] text-paper">{fmtNumber(used)}</span>
          {limit ? `/${fmtNumber(limit)}` : ""}
        </span>
      </span>
      <span className="mt-2 block h-1.5 overflow-hidden rounded-full bg-white/[0.06]" aria-hidden="true">
        <span className={cn("block h-full rounded-full", u.bar)} style={{ width: `${limit ? Math.max(2, u.pct) : 0}%` }} />
      </span>
    </Link>
  );
}

/** Signed-in user at the foot of the sidebar; the whole card opens the account menu. */
function UserCard({ me, onSignOut, signingOut }: { me: MeData; onSignOut: () => void; signingOut: boolean }) {
  const display = me.user.name?.trim() || me.user.email.split("@")[0];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="pressable flex w-full items-center gap-2.5 rounded-[10px] px-1.5 py-1.5 text-left transition-colors duration-150 hover:bg-white/[0.04] focus-visible:outline-2 focus-visible:outline-soft-lime"
          aria-label={`Account menu, signed in as ${me.user.email}`}
        >
          <UserAvatar me={me} className="size-8" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-[510] text-paper">{display}</span>
            <span className="block truncate text-[12px] text-fog">{me.user.email}</span>
          </span>
          <EllipsisVertical className="size-4 shrink-0 text-fog" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="w-60">
        <AccountMenuItems onSignOut={onSignOut} signingOut={signingOut} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface SidebarProps {
  me: MeData;
  collapsed: boolean;
  onToggleCollapsed?: () => void;
  onNavigate?: () => void;
  mobile?: boolean;
  onSearch: () => void;
  onSignOut: () => void;
  signingOut: boolean;
  onWhatsNew: () => void;
}

function Sidebar({ me, collapsed, onToggleCollapsed, onNavigate, mobile, onSearch, onSignOut, signingOut, onWhatsNew }: SidebarProps) {
  const forms = useForms();
  const location = useLocation();
  const dashActive = location.pathname === "/";
  const qc = useQueryClient();
  // Warm the next page's data on hover/focus so it opens without a loading state (motion audit, perceived perf).
  const warm = (to: string) => {
    if (to === "/") qc.prefetchQuery({ queryKey: qk.dashboard, queryFn: api.dashboard, staleTime: 15_000 });
    else if (to === "/account/emails") qc.prefetchQuery({ queryKey: qk.emails, queryFn: api.emails.list, staleTime: 15_000 });
  };

  if (collapsed) {
    const rail: { to: string; label: string; icon: typeof Mail; end?: boolean }[] = [
      { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
      { to: "/forms", label: "Forms", icon: FileText },
      { to: "/ai", label: "MCP server", icon: Bot },
      ...workspaceLinks(me),
    ];
    return (
      <div className="flex h-full flex-col items-center gap-1.5 px-2 py-2">
        <WorkspaceButton me={me} onSignOut={onSignOut} signingOut={signingOut} compact />
        <Tooltip content="Expand sidebar (Ctrl \)" side="right">
          <Button variant="ghost" size="iconSm" onClick={onToggleCollapsed} aria-label="Expand sidebar" className="text-fog">
            <PanelLeftOpen aria-hidden="true" />
          </Button>
        </Tooltip>
        <Tooltip content="Search (Ctrl K)" side="right">
          <Button variant="ghost" size="iconSm" onClick={onSearch} aria-label="Search and commands" className="text-fog">
            <Search aria-hidden="true" />
          </Button>
        </Tooltip>
        <nav aria-label="Dashboard" className="mt-3 flex flex-col items-center gap-1 border-t border-white/[0.06] pt-3">
          {rail.map(({ to, label, icon: Icon, end }) => {
            // Tooltip's Slot merges className as a string, so NavLink's function className can't be used here.
            const active = end ? location.pathname === to : location.pathname === to || location.pathname.startsWith(`${to}/`);
            return (
              <Tooltip key={to} content={label} side="right">
                <Link
                  to={to}
                  aria-label={label}
                  aria-current={active ? "page" : undefined}
                  className={cn(row(active), "size-9 shrink-0 justify-center px-0")}
                >
                  <Icon className="size-[18px]" aria-hidden="true" />
                </Link>
              </Tooltip>
            );
          })}
        </nav>
        <div className="mt-auto">
          <HelpMenu onWhatsNew={onWhatsNew} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col px-2 py-2">
      {/* Top row: brand + plan, then collapse (desktop) or close (drawer). Search stays on Ctrl K. */}
      <div className="flex h-9 items-center gap-2 pl-1.5 max-lg:h-11">
        <Link
          to="/"
          onClick={onNavigate}
          className="flex min-w-0 items-center gap-2 rounded-[6px] text-[14px] font-[590] tracking-[-0.012em] text-paper focus-visible:outline-2 focus-visible:outline-soft-lime"
        >
          <Mark className="h-[14px] w-auto shrink-0" />
          <span className="truncate">WebfreeForm</span>
        </Link>
        <span className="shrink-0 rounded-[6px] border border-white/[0.08] bg-white/[0.04] px-1.5 text-[11.5px] leading-5 font-[510] text-mist">
          {me.plan.name}
        </span>
        <div className="ml-auto flex items-center">
          {mobile ? (
            <SheetClose asChild>
              <Button variant="ghost" size="iconXs" className="text-fog max-lg:size-11 pointer-coarse:size-11" aria-label="Close menu">
                <X aria-hidden="true" />
              </Button>
            </SheetClose>
          ) : (
            <Tooltip content="Collapse sidebar (Ctrl \)">
              <Button variant="ghost" size="iconXs" className="text-fog" onClick={onToggleCollapsed} aria-label="Collapse sidebar">
                <PanelLeftClose aria-hidden="true" />
              </Button>
            </Tooltip>
          )}
        </div>
      </div>

      <WorkspaceSwitcher me={me} />

      <nav aria-label="Dashboard" className="mt-3 min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <Link to="/" onClick={onNavigate} onPointerEnter={() => warm("/")} onFocus={() => warm("/")} className={row(dashActive)} aria-current={dashActive ? "page" : undefined}>
          <LayoutDashboard className="size-4" aria-hidden="true" />
          Dashboard
        </Link>
        <NavLink to="/ai" onClick={onNavigate} className={({ isActive }) => cn(row(isActive), "mt-0.5")}>
          <Bot className="size-4" aria-hidden="true" />
          MCP server
          <span className="ml-auto rounded-full border border-soft-lime/25 bg-soft-lime/[0.07] px-1.5 text-[10.5px]/4 font-[590] text-soft-lime">New</span>
        </NavLink>

        <div className="mt-5">
          <SectionLabel
            label="Forms"
            count={forms.data?.forms.length}
            action={
              canManage(me) && (
                <Tooltip content="New form (C)">
                  <Link
                    to="/forms?new=1"
                    onClick={onNavigate}
                    aria-label="New form"
                    className="flex size-5 items-center justify-center rounded-full border border-white/[0.12] text-fog transition-colors duration-150 hover:border-white/[0.2] hover:text-paper focus-visible:outline-2 focus-visible:outline-soft-lime max-lg:size-9"
                  >
                    <Plus className="size-3" aria-hidden="true" />
                  </Link>
                </Tooltip>
              )
            }
          />
          <FormsList onNavigate={onNavigate} />
        </div>

        <div className="mt-5">
          <SectionLabel label="Workspace" />
          <ul className="space-y-0.5">
            {workspaceLinks(me).map(({ to, label, icon: Icon }) => (
              <li key={to}>
                <NavLink to={to} onClick={onNavigate} onPointerEnter={() => warm(to)} onFocus={() => warm(to)} className={({ isActive }) => row(isActive)}>
                  <Icon className="size-4" aria-hidden="true" />
                  {label}
                </NavLink>
              </li>
            ))}
          </ul>
        </div>
      </nav>

      <div className="mt-3 space-y-2 border-t border-white/[0.06] pt-3">
        <HelpMenu onWhatsNew={onWhatsNew} variant="row" />
        <UsageCard me={me} onNavigate={onNavigate} />
        <UserCard me={me} onSignOut={onSignOut} signingOut={signingOut} />
      </div>
    </div>
  );
}

/** Our own changes, newest first. Keep entries short and true. */
const CHANGELOG: { title: string; body: string }[] = [
  { title: "Teams", body: "Invite up to 3 people to your forms. Admins manage forms and settings, members read submissions. Switch workspace from the sidebar." },
  { title: "Monthly report and usage alerts", body: "A short email each month with your numbers, and alerts at 80% and 100% of your limit. Turn either off in Preferences." },
  { title: "Your time zone", body: "Pick a time zone in My account and every date in the dashboard uses it." },
  { title: "Undo an account deletion", body: "Sign in within 30 days of deleting your account to restore it." },
  { title: "New dashboard layout", body: "A sidebar with your forms, per-form Setup, Settings, Submissions and Integrations pages, a command menu (Ctrl K) and a new account area." },
];

function WhatsNew({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="p-6">
        <SheetTitle>What&apos;s new</SheetTitle>
        <SheetDescription className="mt-1">Recent changes to WebfreeForm.</SheetDescription>
        <ol className="mt-6 space-y-5 border-l border-graphite pl-4">
          {CHANGELOG.map((c) => (
            <li key={c.title} className="relative">
              <span className="absolute top-1.5 -left-[21px] size-2 rounded-full bg-smoke" aria-hidden="true" />
              <h3 className="text-sm font-[590] text-paper">{c.title}</h3>
              <p className="mt-1 text-sm leading-relaxed text-fog">{c.body}</p>
            </li>
          ))}
        </ol>
        <a href={siteUrl("/changelog")} className="mt-6 text-sm text-mist underline-offset-2 hover:text-paper hover:underline">
          Full changelog
        </a>
      </SheetContent>
    </Sheet>
  );
}

export function AppShell({ me }: { me: MeData }) {
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const [whatsNew, setWhatsNew] = useState(false);
  const [collapsed, setCollapsed] = useLocalState(LS_COLLAPSED, false);
  const location = useLocation();
  const qc = useQueryClient();
  const navigate = useNavigate();
  useEffect(() => setDrawer(false), [location.pathname]);
  // New page, new scroll position (motion audit P1-4). Pathname only, so tab/search params keep their place.
  // <main> scrolls from lg up; below lg the document does (status-bar tap, collapsing Safari bars).
  const mainRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
    window.scrollTo({ top: 0 });
  }, [location.pathname]);

  const logout = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.signOut();
      if (error) throw new Error(error.message ?? "Could not sign out.");
    },
    onSuccess: () => {
      qc.clear();
      navigate("/login", { replace: true });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const signOut = useCallback(() => logout.mutate(), [logout]);
  const openPalette = useCallback(() => setPalette(true), []);
  // Animate the sidebar content only after a real toggle, never on page load.
  const [sideAnim, setSideAnim] = useState(false);
  const toggleSidebar = useCallback(() => {
    setSideAnim(true);
    setCollapsed((c) => !c);
  }, [setCollapsed]);
  useShortcuts({ onPalette: openPalette, onToggleSidebar: toggleSidebar, disabled: palette });
  const shell = useMemo(() => ({ openDrawer: () => setDrawer(true), openPalette, toggleSidebar, collapsed }), [openPalette, toggleSidebar, collapsed]);

  const sidebarProps = { me, onSearch: openPalette, onSignOut: signOut, signingOut: logout.isPending, onWhatsNew: () => setWhatsNew(true) };

  return (
    <ShellContext.Provider value={shell}>
      <div className="flex min-h-dvh bg-void lg:h-dvh">
        <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[60] focus:rounded-[6px] focus:bg-paper focus:px-3 focus:py-2 focus:text-void">
          Skip to content
        </a>
        {/*
          Collapse / expand (owner, 2026-12-13: "snappy, use scale"): the width eases in 180ms (strong ease-out,
          no float), the incoming content is laid out at its FINAL width (so text never squeezes mid-way) and
          scales 0.96 -> 1 with a fade from the left edge. The aside clips it while the width catches up.
        */}
        <aside
          className={cn(
            "wff-aside hidden shrink-0 overflow-hidden lg:block",
            collapsed ? "w-14" : "w-[244px]",
          )}
          aria-label="Sidebar"
        >
          <div key={collapsed ? "rail" : "full"} className={cn("h-full", sideAnim && "wff-side-in", collapsed ? "w-14" : "w-[244px]")}>
            <Sidebar {...sidebarProps} collapsed={collapsed} onToggleCollapsed={toggleSidebar} />
          </div>
        </aside>
        <Sheet open={drawer} onOpenChange={setDrawer}>
          <SheetContent side="left" hideClose className="w-[85%] max-w-[300px] bg-void">
            <SheetTitle className="sr-only">Menu</SheetTitle>
            <SheetDescription className="sr-only">Dashboard navigation</SheetDescription>
            <div className="h-full">
              <Sidebar {...sidebarProps} collapsed={false} mobile onNavigate={() => setDrawer(false)} />
            </div>
          </SheetContent>
        </Sheet>
        {/* The floating content panel (APP-FEEL §1). Full-bleed on small screens. */}
        <main
          ref={mainRef}
          id="main"
          tabIndex={-1}
          className="relative min-w-0 flex-1 bg-carbon px-gutter pb-[calc(2.5rem+env(safe-area-inset-bottom))] focus:outline-none lg:m-2 lg:ml-0 lg:overflow-y-auto lg:overscroll-contain lg:[scrollbar-gutter:stable] lg:rounded-xl lg:border lg:border-white/[0.06] lg:pb-10 lg:shadow-[0_1px_4px_rgb(0_0_0/0.25)]"
        >
          <Suspense fallback={<PanelLoading />}>
            <Outlet />
          </Suspense>
        </main>
      </div>
      <CommandPalette open={palette} onOpenChange={setPalette} onSignOut={signOut} />
      <WhatsNew open={whatsNew} onOpenChange={setWhatsNew} />
    </ShellContext.Provider>
  );
}

function PanelLoading() {
  return (
    <div aria-busy="true" className="pt-4">
      <span className="sr-only">Loading</span>
      <Skeleton className="mb-6 h-5 w-40" />
      <Skeleton className="mb-3 h-4 w-3/4" />
      <Skeleton className="h-4 w-1/2" />
    </div>
  );
}
