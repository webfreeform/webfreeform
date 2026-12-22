import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Mail, Plus, Trash2, X } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { ConfirmDialog } from "../../components/app/ConfirmDialog";
import { EdgeList, EdgeRow } from "../../components/app/List";
import { ProTag, SectionCard } from "../../components/app/Status";
import { ErrorCard, LoadingCard } from "../../components/app/States";
import { SwapLabel } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Field } from "../../components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select";
import { api, errorMessage, setWorkspaceId, type MeData, type TeamData, type TeamMember, type TeamRole } from "../../lib/api";
import { qk, useMe } from "../../lib/queries";
import { fmtDate } from "../../lib/utils";
import { ROLE_LABEL } from "../../lib/workspace";

type Invitable = Exclude<TeamRole, "owner">;
const ROLE_HELP = "Admins manage forms, settings, integrations and linked emails. Members can read forms and submissions.";

const initials = (m: { name: string | null; email: string }) =>
  (m.name?.trim() || m.email)
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join("");

export default function Team() {
  const me = useMe();
  const enabled = !!me.data?.features.team.enabled;
  const team = useQuery({ queryKey: [...qk.team, me.data?.workspace.ownerId], queryFn: api.team.get, enabled });

  if (me.isLoading) return <LoadingCard />;
  if (me.isError || !me.data) return <ErrorCard error={me.error} retry={() => me.refetch()} />;
  if (!enabled) {
    return (
      <SectionCard title="Team" badge={<ProTag withLink />} description="Teams aren't included in your plan. Each member would sign in with their own email." />
    );
  }
  if (team.isLoading) return <LoadingCard />;
  if (team.isError || !team.data) return <ErrorCard error={team.error} retry={() => team.refetch()} />;
  return me.data.workspace.role === "owner" ? <OwnerView me={me.data} team={team.data} /> : <MemberView me={me.data} team={team.data} />;
}

function useRefreshTeam() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: qk.team });
    void qc.invalidateQueries({ queryKey: qk.me });
  };
}

function OwnerView({ me, team }: { me: MeData; team: TeamData }) {
  const refresh = useRefreshTeam();
  const seatsUsed = team.members.length - 1 + team.invites.length;
  const full = seatsUsed >= team.maxMembers;
  return (
    <>
      <WorkspaceName current={team.workspaceName} />
      <SectionCard
        title="People"
        description={`${seatsUsed} of ${team.maxMembers} seats used. ${ROLE_HELP}`}
        footer={<InviteForm disabled={full} onDone={refresh} />}
      >
        <EdgeList label="People in this workspace">
          {team.members.map((m) => (
            <MemberRow key={m.userId} member={m} isYou={m.userId === me.user.id} editable={m.role !== "owner"} onChanged={refresh} />
          ))}
          {team.invites.map((i) => (
            <EdgeRow key={i.id} className="hover:bg-transparent active:bg-transparent">
              <Avatar>
                <Mail className="size-4" aria-hidden="true" />
              </Avatar>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm/5 font-[510] text-bone" dir="auto" title={i.email}>
                  {i.email}
                </p>
                <p className="text-[13px]/5 text-fog">
                  Invited as {ROLE_LABEL[i.role].toLowerCase()} · link works until {fmtDate(i.expiresAt, false)}
                </p>
              </div>
              <RevokeInvite id={i.id} email={i.email} onDone={refresh} />
            </EdgeRow>
          ))}
        </EdgeList>
        {full && <p className="text-[13px]/5 text-fog">Your team is full. Remove someone or cancel an invite to add another person.</p>}
      </SectionCard>
    </>
  );
}

function Avatar({ children }: { children: ReactNode }) {
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-graphite text-xs font-[590] text-mist" aria-hidden="true">
      {children}
    </span>
  );
}

function MemberRow({ member, isYou, editable, onChanged }: { member: TeamMember; isYou: boolean; editable: boolean; onChanged: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const setRole = useMutation({
    mutationFn: (role: Invitable) => api.team.setRole(member.userId, role),
    onSuccess: (_d, role) => {
      toast.success(`${member.email} is now ${role === "admin" ? "an admin" : "a member"}`);
      onChanged();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: () => api.team.removeMember(member.userId),
    onSuccess: () => {
      toast.success(`${member.email} was removed`);
      onChanged();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <EdgeRow className="flex-wrap hover:bg-transparent active:bg-transparent sm:flex-nowrap">
      <Avatar>{initials(member)}</Avatar>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm/5 font-[510] text-bone" dir="auto" title={member.name ?? member.email}>
          {member.name || member.email}
          {isYou && <span className="font-normal text-fog"> (you)</span>}
        </p>
        <p className="truncate text-[13px]/5 text-fog" dir="auto">
          {member.name ? `${member.email} · ` : ""}
          {member.role === "owner" ? `Owner since ${fmtDate(member.joinedAt, false)}` : `Joined ${fmtDate(member.joinedAt, false)}`}
        </p>
      </div>
      {editable ? (
        <div className="flex items-center gap-1 max-sm:w-full max-sm:pl-11">
          <Select value={member.role} onValueChange={(v) => setRole.mutate(v as Invitable)} disabled={setRole.isPending}>
            <SelectTrigger className="h-8 w-[112px]" aria-label={`Role for ${member.email}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="admin">Admin</SelectItem>
              <SelectItem value="member">Member</SelectItem>
            </SelectContent>
          </Select>
          <Button size="iconSm" variant="ghost" aria-label={`Remove ${member.email}`} onClick={() => setConfirm(true)} className="-mr-2 max-sm:ml-auto">
            <Trash2 aria-hidden="true" />
          </Button>
          <ConfirmDialog
            open={confirm}
            onOpenChange={setConfirm}
            title="Remove this person?"
            description={`${member.email} loses access to this workspace's forms at once. You can invite them again later.`}
            confirmLabel="Remove"
            pending={remove.isPending}
            onConfirm={() => remove.mutateAsync()}
          />
        </div>
      ) : (
        <span className="icon-line text-[13px] text-fog">{ROLE_LABEL[member.role]}</span>
      )}
    </EdgeRow>
  );
}

function RevokeInvite({ id, email, onDone }: { id: string; email: string; onDone: () => void }) {
  const revoke = useMutation({
    mutationFn: () => api.team.revokeInvite(id),
    onSuccess: () => {
      toast.success("Invite cancelled");
      onDone();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Button size="sm" variant="secondary" onClick={() => revoke.mutate()} disabled={revoke.isPending} aria-label={`Cancel the invite to ${email}`}>
      <X aria-hidden="true" /> Cancel invite
    </Button>
  );
}

function InviteForm({ disabled, onDone }: { disabled: boolean; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Invitable>("member");
  const openBtn = useRef<HTMLButtonElement>(null);
  const invite = useMutation({
    mutationFn: () => api.team.invite(email, role),
    onSuccess: ({ invite: i }) => {
      toast.success("Invite sent", { description: `We emailed ${i.email} a link to join. It works for 7 days.` });
      close();
      onDone();
    },
  });
  const close = () => {
    setOpen(false);
    setEmail("");
    setRole("member");
    invite.reset();
    requestAnimationFrame(() => openBtn.current?.focus());
  };
  if (!open) {
    return (
      <Button ref={openBtn} onClick={() => setOpen(true)} disabled={disabled}>
        <Plus aria-hidden="true" /> Invite someone
      </Button>
    );
  }
  return (
    <form
      aria-labelledby="invite-title"
      className="wff-float-in w-full space-y-4 rounded-[8px] p-4 shadow-card"
      onSubmit={(e) => {
        e.preventDefault();
        if (!invite.isPending) invite.mutate();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !invite.isPending) {
          e.preventDefault();
          close();
        }
      }}
    >
      <div>
        <h3 id="invite-title" className="text-sm/5 font-[590] text-paper">
          Invite someone
        </h3>
        <p className="mt-1 text-[13px]/5 text-fog">They get an email with a link. They sign in with that address to join.</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-[1fr_140px]">
        <Field id="invite-email" label="Email address" error={invite.error ? errorMessage(invite.error) : null}>
          <Input
            id="invite-email"
            type="email"
            inputMode="email"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="send"
            required
            autoFocus
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="name@example.com"
            aria-invalid={invite.isError || undefined}
            aria-describedby={invite.error ? "invite-email-error" : undefined}
          />
        </Field>
        <Field id="invite-role" label="Role">
          <Select value={role} onValueChange={(v) => setRole(v as Invitable)}>
            <SelectTrigger id="invite-role">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="admin">Admin</SelectItem>
              <SelectItem value="member">Member</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>
      <p className="text-[13px]/5 text-fog">{ROLE_HELP}</p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="secondary" onClick={close} disabled={invite.isPending}>
          Cancel
        </Button>
        <Button type="submit" disabled={invite.isPending || !email.trim()}>
          <SwapLabel labels={["Send invite", "Sending…"]} active={invite.isPending ? 1 : 0} />
        </Button>
      </div>
    </form>
  );
}

function WorkspaceName({ current }: { current: string }) {
  const [typed, setName] = useState<string | null>(null);
  const name = typed ?? current;
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: () => api.team.rename(name.trim()),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.team });
      void qc.invalidateQueries({ queryKey: qk.me });
      toast.success("Workspace name saved");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const unchanged = name.trim() === current || !name.trim();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!unchanged) save.mutate();
      }}
    >
      <SectionCard
        title="Workspace name"
        description="People you invite see this name in their sidebar and in the invite email."
        footer={
          <Button type="submit" variant="secondary" disabled={save.isPending || unchanged}>
            <SwapLabel labels={["Save", "Saving…"]} active={save.isPending ? 1 : 0} />
          </Button>
        }
      >
        <Field id="ws-name" label="Name">
          <Input id="ws-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoComplete="organization" enterKeyHint="done" />
        </Field>
      </SectionCard>
    </form>
  );
}

function MemberView({ me, team }: { me: MeData; team: TeamData }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState(false);
  const leave = useMutation({
    mutationFn: () => api.team.removeMember(me.user.id),
    onSuccess: () => {
      toast.success(`You left ${team.workspaceName}`);
      setWorkspaceId(null);
      navigate("/");
      void qc.resetQueries();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const role = me.workspace.role;
  return (
    <>
      <SectionCard
        title={team.workspaceName}
        description={`You're ${role === "admin" ? "an admin" : "a member"} of this workspace. ${ROLE_HELP} Only the owner can invite or remove people.`}
      >
        <EdgeList label="People in this workspace">
          {team.members.map((m) => (
            <MemberRow key={m.userId} member={m} isYou={m.userId === me.user.id} editable={false} onChanged={() => undefined} />
          ))}
        </EdgeList>
      </SectionCard>
      <SectionCard
        title="Leave this workspace"
        danger
        description="You lose access to its forms and submissions at once. Your own forms aren't affected. The owner can invite you again."
        footer={
          <Button variant="outlineDanger" onClick={() => setConfirm(true)}>
            Leave workspace
          </Button>
        }
      />
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Leave ${team.workspaceName}?`}
        description="You'll be taken back to your own forms."
        confirmLabel="Leave"
        pending={leave.isPending}
        onConfirm={() => leave.mutateAsync()}
      />
    </>
  );
}
