'use client';

import React, { useEffect, useState } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useToast } from '@/hooks/use-toast';
import { AuthContext } from '@/app/providers';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { useNavigate } from 'react-router-dom';
import { Loader2, Microscope, Trash2, Search, Settings, Folder, Plus as PlusIcon } from 'lucide-react';
import { useDimensions } from '@react-hook/resize';

interface PluginAllowlistEntry {
  id: string;
  name: string;
  version: string;
  sourceUrl: string;
  sha256: string;
  description: string | null;
  addedBy: string;
  createdAt: string;
}

interface ServerPlugin {
  serverId: string;
  pluginId: string;
  enabled: boolean;
  config: Record<string, unknown>;
  installedAt: string;
}

interface PluginAllowlistResponse {
  data: PluginAllowlistEntry[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
}

interface ServerPluginsResponse {
  data: ServerPlugin[];
}

export default function PluginBrowser({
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

  const [queryClient] = useQuery();
  const { toast } = useToast();
  const [navigate] = useNavigate();
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [newPlugin, setNewPlugin] = useState<{
    name: string;
    version: string;
    sourceUrl: string;
    sha256: string;
    description?: string;
  }>({ name: '', version: '', sourceUrl: '', sha256: '' });

  // Get allowlist
  const { data: allowlist, isLoading: loadingAllowlist } = useQuery<PluginAllowlistResponse>({
    queryKey: ['plugins', 'allowlist'],
    queryFn: () => api.getPluginAllowlist(),
    enabled: !!serverId,
  });

  // Get server's installed plugins
  const { data: installedPlugins, isLoading: loadingInstalled } = useQuery<ServerPluginsResponse>({
    queryKey: ['server', serverId, 'plugins'],
    queryFn: () => api.getServerPlugins(serverId),
    enabled: !!serverId,
  });

  // Add to allowlist mutation
  const { mutateAsync: addToAllowlist, isPending: adding } = useMutation({
    mutationFn: async (plugin: {
      name: string;
      version: string;
      sourceUrl: string;
      sha256: string;
      description?: string;
    }) => {
      const result = await api.addToAllowlist(plugin);
      setNewPlugin({ name: '', version: '', sourceUrl: '', sha256: '' });
      setShowAddDialog(false);
      toast({
        title: 'Plugin added',
        description: `${plugin.name} v${plugin.version} added to allowlist`,
      });
      return result;
    },
    onError: (error: any) => {
      toast({
        title: 'Failed to add plugin',
        description: error?.message || 'Unknown error',
        variant: 'destructive',
      });
    },
  });

  if (!serverId || isLoading) {
    return (
      <Card className="h-64">
        <CardHeader>
          <CardTitle>Plugin Browser: {serverName}</CardTitle>
        </Header>
        <CardContent>{isLoading ? 'Starting server...' : 'Select a server to browse plugins'}</CardContent>
      </Card>
    );
  }

  if (server.status !== 'running') {
    return (
      <Card className="h-64">
        <CardHeader>
          <CardTitle>Plugin Browser: {serverName}</CardTitle>
        </Header>
        <CardContent>
          <p className="text-center text-muted-foreground mb-4">
            Server is {server.status}. Start the server to manage plugins.
          </p>
          <div className="text-center">
            <Button
              onClick={() => window.location.href = `/dashboard/servers/${serverId}`}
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

  return (
    <Card className="p-4 max-w-2xl">
      <CardHeader>
        <CardTitle>Plugin Browser: {serverName}</CardTitle>
      </Header>

      <CardContent>
        {/* Installed plugins section */}
        <div className="mb-4">
          <div className="flex items-center justify-between text-sm text-muted-foreground mb-2">
            <span>Installed Plugins</span>
            {server.plugins?.length > 0 ? (
              <span className="text-xs font-medium text-green-600">
                {server.plugins.length} installed
              </span>
            ) : (
              <span>None</span>
            )}
          </div>

          {installedPlugins.data?.length > 0 ? (
            <div className="space-y-2 max-h-40 overflow-y-auto">
              {installedPlugins.data.map((plugin) => (
                <div key={plugin.pluginId} className="p-2 rounded-lg bg-muted/50 border border-muted/20 flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <Microscope className="h-4 w-4 text-green-500" />
                    <span className="font-medium">{plugin.pluginId}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant={plugin.enabled ? 'outline' : 'secondary'}
                      size="icon"
                      title={plugin.enabled ? 'Disable' : 'Enable'}
                      onClick={() => {
                        // TODO: Implement toggle
                      }}
                    >
                      {plugin.enabled ? <Settings className="h-3 w-3" /> : <PlayZap className="h-3 w-3" />}
                    </Button>
                    <Button
                      variant="link"
                      size="icon"
                      title="Configure"
                      onClick={() => {
                        // TODO: Open config modal
                      }}
                    >
                      <Cog6 className="h-3 w-3" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-center text-muted-foreground text-sm py-8">
              No plugins installed. Add from the allowlist below.
            </p>
          )}
        </div>

        {/* Allowlist section */}
        {allowlist.data.length > 0 ? (
          <div>
            <div className="flex items-center justify-between text-sm text-muted-foreground mb-2">
              <span>Allowlist</span>
              <span className="text-xs">
                {allowlist.data.length} available
              </span>
            </div>

            <div className="space-y-2 max-h-40 overflow-y-auto">
              {allowlist.data.map((plugin) => (
                <div
                  key={plugin.id}
                  className="p-2 rounded-lg bg-muted/50 border border-muted/20 flex items-center justify-between cursor-pointer select-none hover:bg-muted/60 transition-colors"
                  onClick={() => {
                    // Install plugin
                    api.installPlugin(serverId, { pluginId: plugin.id });
                    navigate(`/dashboard/servers/${serverId}/plugins`);
                  }}
                >
                  <div className="flex items-center gap-3">
                    <Folder className="h-4 w-4 text-blue-500" />
                    <span className="font-medium text-sm">{plugin.name}</span>
                    <span className="text-xs text-muted-foreground">{plugin.version}</span>
                  </div>
                  <Button
                    variant="link"
                    size="icon"
                    title="Install"
                    onClick={() => {
                      api.installPlugin(serverId, { pluginId: plugin.id });
                      navigate(`/dashboard/servers/${serverId}/plugins`);
                    }}
                  >
                    <PlusIcon className="h-3 w-3" />
                  </Button>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <p className="text-center text-muted-foreground py-8">
            No plugins in allowlist. Add via dashboard.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

// Export for use in dashboard
export { PluginBrowser };
