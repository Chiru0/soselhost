'use client';

import React, { useEffect, useState } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useToast } from '@/hooks/use-toast';
import { AuthContext } from '@/app/providers';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Button, Dialog, DialogContent, DialogHeader, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { Input, InputRightFrom, InputRightSeparator } from '@/components/ui/input';
import { useNavigate } from 'react-router-dom';
import { Loader2, Microscope, Zap, Loader3, Trash2, Download, CloudDownload, Folder, FileText, FolderOpen, History } from 'lucide-react';

interface Backup {
  id: string;
  serverId: string;
  hostId: string | null;
  resticSnapshotId: string;
  sizeBytes: number;
  sha256: string;
  fileCount: number;
  worldSizeBytes: number;
  status: 'pending' | 'uploading' | 'verified' | 'failed' | 'restoring';
  createdAt: string;
  verifiedAt: string | null;
  notes: string | null;
}

interface BackupListResponse {
  data: Backup[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
}

export default function BackupManagement({
  serverId,
  serverName,
}: {
  serverId: string;
  serverName: string;
}) {
  const { data: session } = useContext(AuthContext);
  const [queryClient] = useQuery();
  const { toast } = useToast();
  const [navigate] = useNavigate();

  // Get backups
  const { data: backups, isLoading, refetch } = useQuery<BackupListResponse>({
    queryKey: ['backups', serverId],
    queryFn: () => api.getBackups(serverId),
    enabled: !!serverId,
  });

  // Create backup mutation
  const { mutateAsync: createBackup, isPending: creating } = useMutation({
    mutationFn: async () => {
      const result = await api.createBackup(serverId, `Manual backup at ${new Date().toLocaleString()}`);
      refetch();
      return result;
    },
    onSuccess: () => {
      toast({
        title: 'Backup created',
        description: 'Backup initiated and uploaded to Cloudflare R2',
      });
    },
    onError: (error: any) => {
      toast({
        title: 'Backup failed',
        description: error?.message || 'Unknown error',
        variant: 'destructive',
      });
    },
  });

  // Restore backup mutation
  const { mutateAsync: restoreBackup, isPending: restoring } = useMutation({
    mutationFn: async ({ backupId, targetHostId }: { backupId: string; targetHostId: string }) => {
      await api.restoreBackup(backupId, targetHostId);
      toast({
        title: 'Restore initiated',
        description: 'Backup restore started on target host',
      });
    },
    onError: (error: any) => {
      toast({
        title: 'Restore failed',
        description: error?.message || 'Unknown error',
        variant: 'destructive',
      });
    },
  });

  if (!serverId) {
    return (
      <Card className="h-64">
        <CardHeader>
          <CardTitle>Backup Management: {serverName}</CardTitle>
        </Header>
        <CardContent>Select a server to manage backups</CardContent>
      </Card>
    );
  }

  if (isLoading) {
    return (
      <Card className="h-64">
        <CardHeader>
          <CardTitle>Backup Management: {serverName}</CardTitle>
        </Header>
        <CardContent>
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-8 w-8 animate-spin mr-2" />
            Loading backups...
          </div>
        </CardContent>
      </Card>
    );
  }

  if (serverName && backups.data.length === 0) {
    return (
      <Card className="h-64">
        <CardHeader>
          <CardTitle>Backup Management: {serverName}</CardTitle>
        </Header>
        <CardContent>
          <p className="text-center text-muted-foreground">
            No backups found. Create your first backup below.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="p-4">
      <CardHeader>
        <CardTitle>Backup Management: {serverName}</CardTitle>
      </CardHeader>

      <CardContent>
        {/* Stats row */}
        <div className="grid grid-cols-2 gap-2 mb-4">
          <div>
            <div className="text-2xl font-bold">{backups.data.length}</div>
            <div className="text-sm text-muted-foreground">Total Backups</div>
          </div>
          <div>
            {backups.data.filter(b => b.status === 'verified').length > 0 ? (
              <div>
                <div className="text-2xl font-bold">{backups.data.filter(b => b.status === 'verified').length}</div>
                <div className="text-sm text-muted-foreground">Verified</div>
              </div>
            ) : (
              <div>
                <div className="text-2xl font-bold">0</div>
                <div className="text-sm text-muted-foreground">Verified</div>
              </div>
            )}
          </div>
        </div>

        {/* Backups list */}
        <div className="space-y-3 max-h-96 overflow-y-auto">
          {backups.data.map((backup) => (
            <div key={backup.id} className="p-3 rounded-lg bg-muted/50 border border-muted/20 hover:bg-muted/60 transition-colors">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  {backup.status === 'verified' && <Microscope className="h-4 w-4 text-green-500" />}
                  {backup.status === 'uploading' && <Loader3 className="h-4 w-4 text-yellow-500" />}
                  {backup.status === 'failed' && <Trash2 className="h-4 w-4 text-red-500" />}
                  {backup.status === 'restoring' && <Loader3 className="h-4 w-4 text-cyan-500" />}
                  <span className="text-sm text-muted-foreground capitalize">{backup.status}</span>
                </div>
                <span className="text-xs text-muted-foreground">
                  {new Date(backup.createdAt).toLocaleDateString()}
                </span>
              </div>
              <div className="mt-2 text-xs text-muted-foreground">
                <div>Size: {formatBytes(backup.worldSizeBytes || backup.sizeBytes)}</div>
                <div>Files: {backup.fileCount || 0}</div>
                <div>SHA256: {backup.sha256.substring(0, 16)}...</div>
              </div>
            </div>
          ))}
        </div>

        {/* Action buttons */}
        {backups.data.length > 0 ? (
          <div className="mt-4 flex gap-2">
            <Button
              onClick={() => navigate(`/dashboard/servers/${serverId}/backups`)}
              variant="outline"
              size="icon"
              title="Manage Backups"
            >
              <Download className="h-4 w-4" />
            </Button>
          </div>
        ) : (
          <div className="mt-4">
            <Button
              onClick={() => createBackup()}
              disabled={creating}
              className="w-full">
              {creating ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Create Backup
              ) : (
                <div className="flex items-center gap-2">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className="h-4 w-4"
                    viewBox="0 0 20 20"
                    fill="currentColor"
                  >
                    <path
                      d="M10 5a1 1 0 011 1v3a1 1 0 11-2 0V6a1 1 0 011-1zm-1 2a1 1 0 00-1 1v3a1 1 0 102 0V6a1 1 0 00-1-1zm7.707-4.293a1 1 0 011.414 1.414l-3 3a1 1 0 01-1.414 0l-3-3a1 1 0 011.414-1.414l1.006 1.006c.296.296.296.774 0 1.06l-2.5 2.5a1 1 0 01-.707.272l2.25-2.25a1 1 0 011.414 1.414l4.5-4.5z"
                    />
                  </svg>
                  Create Backup
                </div>
              )}
            </Button>
          </div>
        )}

        {/* Restore section */}
        {backups.data.length > 0 && (
          <div className="mt-4 p-3 rounded-lg bg-blue-50/20 border border-blue-500/30">
            <h4 className="text-sm font-medium mb-2">Restore Backup</h4>
            <p className="text-xs text-blue-500 mb-3">
              Select a verified backup to restore to a different host
            </p>
            <div className="space-y-2">
              {backups.data
                .filter((b) => b.status === 'verified')
                .map((backup) => (
                  <div key={backup.id} className="p-2 rounded bg-blue-50/30 text-xs">
                    <span className="font-medium">#{backup.id.substring(0, 8)}</span>
                    <span className="ml-2 text-blue-600 cursor-pointer" onClick={() => {
                      restoreBackup({ backupId: backup.id, targetHostId: '' });
                    }}>
                      Restore
                    </span>
                  </div>
                ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}

// Export for use in other components
export { BackupManagement };
