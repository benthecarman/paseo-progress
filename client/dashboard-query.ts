import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type DashboardResult, getDashboard, subscribeDashboard } from "../shared/rpc";

type FetchDashboard = (input: { workspaceId: string; workspaceDirectory: string; since?: string }) => Promise<RpcOutput<typeof getDashboard>>;

export const POLL_MS = 3_000;

// `previous` is what the cache already holds. Polls send its version, and an
// "unchanged" reply keeps that same object, so nothing re-renders.
export function dashboardQueryOptions(
  fetchDashboard: FetchDashboard,
  hostId: string,
  workspaceId: string,
  directory: string | null,
  previous?: () => DashboardResult | undefined,
  onScreen = true,
  poll = true,
) {
  return {
    queryKey: ["progress", "dashboard", hostId, workspaceId, directory],
    queryFn: async (): Promise<DashboardResult> => {
      const last = previous?.();
      const result = await fetchDashboard({ workspaceId, workspaceDirectory: directory!, ...(last ? { since: last.version } : {}) });
      return "unchanged" in result && last ? last : (result as DashboardResult);
    },
    enabled: Boolean(directory) && onScreen,
    staleTime: poll ? POLL_MS : Infinity,
    refetchInterval: poll ? POLL_MS : (false as const),
  };
}

export function useDashboard(hostId: string, workspaceId: string, directory: string | null, onScreen = true) {
  const fetchDashboard = useRpc(getDashboard);
  const queryClient = useQueryClient();
  const queryKey = ["progress", "dashboard", hostId, workspaceId, directory] as const;

  const subState = useSubscription(
    subscribeDashboard,
    { workspaceId, workspaceDirectory: onScreen && directory ? directory : "" },
    (data) => {
      if (!directory || !onScreen) return;
      queryClient.setQueryData(queryKey, data);
    },
  );

  const pollFallback = subState.status === "error";
  const options = dashboardQueryOptions(
    fetchDashboard,
    hostId,
    workspaceId,
    directory,
    () => queryClient.getQueryData<DashboardResult>(queryKey),
    onScreen,
    pollFallback,
  );
  return useQuery(options);
}
