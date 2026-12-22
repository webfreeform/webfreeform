import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Users } from "lucide-react";
import { useNavigate, useParams } from "react-router";
import { SwapLabel } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { api, errorMessage, setWorkspaceId } from "../../lib/api";
import { useMe } from "../../lib/queries";

/** /invite/:token: a team invite from email. Opening the page does nothing; the button joins. */
export default function AcceptInvite() {
  const { token = "" } = useParams();
  const me = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const accept = useMutation({
    mutationFn: () => api.team.acceptInvite(token),
    onSuccess: ({ ownerId }) => {
      setWorkspaceId(ownerId);
      navigate("/", { replace: true });
      void qc.resetQueries();
    },
  });
  return (
    <div className="flex min-h-[60dvh] items-center justify-center py-10">
      <div className="w-full max-w-[420px]">
        <span className="mb-4 flex size-10 items-center justify-center rounded-full bg-white/[0.06] text-mist" aria-hidden="true">
          <Users className="size-5" />
        </span>
        <h1 className="text-xl font-[590] tracking-[-0.012em] text-paper">Join a team</h1>
        <p className="mt-2 text-sm text-fog">
          You were invited to work on someone else&apos;s forms. After you join, switch between your own forms and the team&apos;s from the
          sidebar.
        </p>
        <p className="mt-2 text-sm text-fog">
          The invite only works for the address it was sent to. You&apos;re signed in as{" "}
          <strong className="break-all text-paper" dir="auto">
            {me.data?.user.email}
          </strong>
          .
        </p>
        {accept.isError && (
          <p role="alert" className="mt-4 rounded-[8px] bg-soft-red/[0.08] p-3 text-sm text-soft-red">
            {errorMessage(accept.error)}
          </p>
        )}
        <div className="mt-6 flex flex-wrap gap-2">
          <Button onClick={() => accept.mutate()} disabled={accept.isPending || !token}>
            <SwapLabel labels={["Accept invite", "Joining…"]} active={accept.isPending ? 1 : 0} />
          </Button>
          <Button variant="secondary" onClick={() => navigate("/", { replace: true })} disabled={accept.isPending}>
            Not now
          </Button>
        </div>
      </div>
    </div>
  );
}
