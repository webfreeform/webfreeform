import { useQuery } from "@tanstack/react-query";
import { EdgeList, EdgeRow, GroupHeader } from "../components/app/List";
import { ErrorCard, LoadingCard, PageHeader } from "../components/app/States";
import { Badge, StatusText } from "../components/ui/badge";
import { api, type AdminUser } from "../lib/api";
import { qk, useMe } from "../lib/queries";
import { count, fmtAgo, fmtDate } from "../lib/utils";
import NotFound from "./NotFound";

const STAGE: Record<AdminUser["stage"], string> = {
  live: "Live on a website",
  refused: "Turned away",
  testing: "Tests or API only",
  none: "No messages yet",
};

function Stage({ u }: { u: AdminUser }) {
  if (u.stage === "live") return <StatusText>{STAGE.live}</StatusText>;
  if (u.stage === "refused")
    return (
      <Badge variant="warning" dot>
        {STAGE.refused}
      </Badge>
    );
  return <StatusText tone="off">{STAGE[u.stage]}</StatusText>;
}

/** Site admin only (users.role = 'admin'): who signed up and whether their forms are live. The server checks the role. */
export default function AdminUsers() {
  const me = useMe();
  const siteAdmin = !!me.data?.user.siteAdmin;
  const q = useQuery({ queryKey: qk.adminUsers, queryFn: api.admin.users, enabled: siteAdmin });
  if (me.data && !siteAdmin) return <NotFound />;
  const users = q.data?.users ?? [];
  const live = users.filter((u) => u.stage === "live").length;
  return (
    <>
      <PageHeader title="Users" />
      {q.isLoading ? (
        <LoadingCard rows={4} />
      ) : q.isError ? (
        <ErrorCard error={q.error} retry={() => q.refetch()} />
      ) : q.data ? (
        <>
          <GroupHeader>
            {count(q.data.total, "account")}, {live} live on a website
            {q.data.total > users.length && <span className="font-normal text-fog"> · showing the newest {users.length}</span>}
          </GroupHeader>
          <EdgeList label="Accounts, newest first">
            {users.map((u) => (
              <EdgeRow key={u.id} className="flex-col items-start gap-1 md:flex-row md:items-center md:gap-4">
                <div className="max-w-full min-w-0 md:flex-1">
                  <p dir="auto" className="truncate text-start text-sm/5 font-[510] text-bone">
                    {u.name || u.email}
                  </p>
                  {u.name && <p className="truncate text-[13px]/5 text-fog">{u.email}</p>}
                </div>
                <div className="max-w-full min-w-0 md:flex-1">
                  <Stage u={u} />
                  {u.sites.length > 0 && (
                    <p className="truncate text-[13px]/5 text-mist" title={u.sites.join(", ")}>
                      {u.sites.slice(0, 2).join(", ")}
                      {u.sites.length > 2 && ` and ${u.sites.length - 2} more`}
                    </p>
                  )}
                </div>
                <p className="text-[13px]/5 text-fog tabular-nums md:w-48">
                  {count(u.forms, "form")}, {count(u.messages, "message")}
                  {u.lastMessageAt && <span className="block">Last one {fmtAgo(u.lastMessageAt)}</span>}
                </p>
                <p className="text-[13px]/5 text-fog md:w-36">
                  <span className="capitalize">{u.plan}</span>
                  <span className="max-md:before:content-['_·_'] md:block">Joined {fmtDate(u.createdAt, false)}</span>
                </p>
              </EdgeRow>
            ))}
          </EdgeList>
        </>
      ) : null}
    </>
  );
}
