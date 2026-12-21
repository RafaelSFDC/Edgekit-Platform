import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { SecuritySettings } from '../../types';
import {
  fetchAuditLogs,
  fetchSecuritySettings,
  updateSecuritySettings,
} from '../../services/api';

export function useSecuritySettingsQuery() {
  return useQuery({
    queryKey: ['admin', 'settings', 'security'],
    queryFn: fetchSecuritySettings,
    staleTime: 1000 * 30,
  });
}

export function useAuditLogsQuery(limit = 25) {
  return useQuery({
    queryKey: ['admin', 'audit-logs', limit],
    queryFn: () => fetchAuditLogs({ limit }),
    staleTime: 1000 * 15,
  });
}

export function useUpdateSecuritySettingsMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (settings: Partial<SecuritySettings>) => updateSecuritySettings(settings),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ['admin', 'settings', 'security'],
      });
    },
  });
}
