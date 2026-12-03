'use client';

import React, { useEffect, useState } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useToast } from '@/hooks/use-toast';
import { AuthContext } from '@/app/providers';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Button, Input } from '@/components/ui/input';
import { useNavigate } from 'react-router-dom';
import { Folder, FileText, Loader2, Trash2, Search, Settings, Plus } from 'lucide-react';
import { useDimensions } from '@react-hook/resize';

interface ServerFile {
  name: string;
  path: string;
  size: number;
  modTime: number;
  isDir: boolean;
}

interface FileListResponse {
  files: ServerFile[];
  total: number;
}

export default function FileManager({
  serverId,
  serverName,
}: {
  serverId: string;
  serverName: string;
}) {
  const { data: session } = useContext(AuthContext);
  const { data: server, isLoading } = useQuery({
    queryKey: ['server', serverId],
    queryFn: () => api.getServer(serverId),
    enabled: !!serverId,
  });

  const [path, setPath] = useState<string>('.');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [refresh, setRefresh] = useState(0);
  const [navigate] = useNavigate();
  const { toast } = useToast();

  // Get file list
  const { data: fileList, isFilesLoading, refetch } = useQuery<FileListResponse>({
    queryKey: ['files', serverId, path, searchQuery],
    queryFn: () => api.listFiles(serverId, path),
    enabled: !!serverId && !isLoading,
    refetchInterval: false,
  });

  // Upload file mutation
  const { mutateAsync: uploadFile, isPending: uploading } = useMutation({
    mutationFn: async (file: File) => {
      const formData = new FormData();
      formData.append('file', file);
      // In production, would upload to R2 or agent workdir
      // For now, just notify
      toast({
        title: 'Upload not implemented',
        description: 'File upload to server workdir coming in Phase 3',
        variant: 'information',
      });
      return { success: true };
    },
    onError: (error: any) => {
      toast({
        title: 'Upload failed',
        description: error?.message || 'Unknown error',
        variant: 'destructive',
      });
    },
  });

  if (!serverId || isLoading) {
    return (
      <Card className="h-64">
        <CardHeader>
          <CardTitle>File Manager: {serverName}</CardTitle>
        </Header>
        <CardContent>{isLoading ? 'Starting server...' : 'Select a server to manage files'}</CardContent>
      </Card>
    );
  }

  if (serverStatus !== 'running') {
    return (
      <Card className="h-64">
        <CardHeader>
          <CardTitle>File Manager: {serverName}</CardTitle>
        </Header>
        <CardContent>
          <p className="text-center text-muted-foreground mb-4">
            Server is {server.status}. Start the server to access files.
          </p>
          <div className="text-center">
            <Button
              onClick={() => navigate(`/dashboard/servers/${serverId}`)}
              variant="outline"
              size="sm"
            >
              Start Server
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  const files = fileList?.files || [];
  const currentDir = path === '.' ? 'Server Root' : path;

  return (
    <Card className="p-4 max-w-2xl">
      <CardHeader className="flex flex-col sm:flex-row justify-between">
        <CardTitle>File Manager: {serverName}</CardTitle>
        <div className="text-xs text-muted-foreground">
          {currentDir}
        </div>
      </CardHeader>

      <CardContent>
        {/* Path bar + search */}
        <div className="mb-4 flex gap-2">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setPath('.')}
            disabled={path === '.'}
            title="Go to root"
          >
            <Loader2 className="h-4 w-4" />
          </Button>
          <Input
            placeholder="Search files..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="flex-1 border rounded-l-lg"
            disabled={uploading}
          />
          <Button
            onClick={() => uploadFile(new File([], 'placeholder'))}
            disabled={uploading || !searchQuery}
            variant="secondary"
            size="icon"
            title="Upload"
          >
            <Plus className="h-4 w-4" />
          </Button>
        </div>

        {/* File list */}
        {isFilesLoading ? (
          <div className="h-[300px] flex items-center justify-center py-8">
            <Loader2 className="h-8 w-8 animate-spin mr-2" />
            Loading files...
          </div>
        ) : (
          <div className="space-y-1 max-h-80 overflow-y-auto">
            {files.map((file) => (
              <div
                key={file.name}
                className="p-2 rounded-lg bg-muted/50 border border-muted/20 hover:bg-muted/60 cursor-pointer select-none"
                onClick={() => setPath(file.path)}
              >
                <div className="flex items-center gap-3">
                  {file.isDir ? (
                    <Folder className="h-4 w-4 text-blue-500" />
                  ) : (
                    <FileText className="h-4 w-4 text-gray-400" />
                  )}
                  <span className="text-sm text-muted-foreground flex-1 truncate">
                    {file.name}
                  </span>
                  {file.isDir && (
                    <Search className="h-3 w-3 text-muted-foreground opacity-50 ml-2" />
                  )}
                  {!file.isDir && (
                    <span className="text-xs text-muted-foreground ml-2">
                      {formatSize(file.size)}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Action buttons row */}
        {files.length > 0 ? (
          <div className="mt-3 flex gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setRefresh(prev => prev + 1)}
              title="Refresh"
            >
              <Loader2 className="h-3 w-3 mr-1" /> Refresh
            </Button>
          </div>
        ) : (
          <div className="mt-3 text-center text-muted-foreground">
            No files in {currentDir}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function formatSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}
