import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useNavigate } from "react-router";
import { currentWorkspaceId, setWorkspaceId, type MeData, type TeamRole } from "./api";

/**
 * Team workspaces (WP6). Each tab has its selected workspace, an owner id kept in api.ts, which sends it as
 * X-Workspace-Id on every call; the server checks membership (src/server/team.ts). The server is the authority:
 * /me says which workspace it actually used.
 */

/** Forget a stored choice the server did not honour (removed from the team, owner gone) or that is the user's own. */
export function syncStoredWorkspace(me: MeData) {
  const stored = currentWorkspaceId();
  if (!stored) return;
  if (stored === me.user.id || stored !== me.workspace.ownerId) setWorkspaceId(null);
}

const RANK: Record<TeamRole, number> = { member: 1, admin: 2, owner: 3 };

/** Mirrors the server's role guard: admins manage forms, settings, integrations and linked emails; owners everything. */
export const canManage = (me: MeData, need: Exclude<TeamRole, "member"> = "admin") => RANK[me.workspace.role] >= RANK[need];

export const ROLE_LABEL: Record<TeamRole, string> = { owner: "Owner", admin: "Admin", member: "Member" };

/** Switch workspace: drop every cached query (they belong to the old workspace) and start at the overview. */
export function useSwitchWorkspace() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  return useCallback(
    (ownerId: string, ownId: string) => {
      setWorkspaceId(ownerId === ownId ? null : ownerId);
      navigate("/");
      void qc.resetQueries();
    },
    [qc, navigate],
  );
}
