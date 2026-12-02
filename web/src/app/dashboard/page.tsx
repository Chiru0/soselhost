'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { cn, formatBytes, formatDate, getStatusColor, getStatusLabel } from '@/lib/utils';
import {
  Server,
  Cpu,
  Database,
  Users,
  Activity,
  TrendingUp,
  AlertTriangle,
  CheckCircle,
  XCircle,
  Loader2,
} from 'lucide-react';
import { useState, useEffect } from 'react';

interface DashboardStats {
  servers: { total: number; running: number; stopped: number; error: number };
  hosts: { total: number; online: number; offline: number; maintenance: number };
  players: { total: number; peak: number };
  backups: { total: number; recent: number };
}

export default function DashboardPage() {
  const [stats, setStats] = useState<DashboardStats>({
    servers: { total: 0, running: 0, stopped: 0, error: 0 },
    hosts: { total: 0, online: 0, offline: 0, maintenance: 0 },
    players: { total: 0, peak: 0 },
    backups: { total: 0, recent: 0 },
  });

  const { data: servers, isLoading: serversLoading } = useQuery({
    queryKey: ['servers'],
    queryFn: () => api.getServers({ pageSize: 100 }),
    select: (data) => data.data,
  });

  const { data: hosts, isLoading: hostsLoading } = useQuery({
    queryKey: ['hosts'],
    queryFn: () => api.getHosts({ pageSize: 100 }),
    select: (data) => data.data,
  });

  // Compute stats from fetched data
  useEffect(() => {
    if (servers && hosts) {
      setStats({
        servers: {
          total: servers.length,
          running: servers.filter(s => s.status === 'running').length,
          stopped: servers.filter(s => s.status === 'stopped').length,
          error: servers.filter(s => s.status === 'error').length,
        },
        hosts: {
          total: hosts.length,
          online: hosts.filter(h => h.status === 'online').length,
          offline: hosts.filter(h => h.status === 'offline').length,
          maintenance: hosts.filter(h => h.status === 'maintenance').length,
        },
        players: {
          total: servers.reduce((sum, s) => sum + (s.status === 'running' ? 1 : 0), 0), // Simplified
          peak: 0,
        },
        backups: {
          total: 0,
          recent: 0,
        },
      });
    }
  }, [servers, hosts]);

  const statCards = [
    {
      name: 'Total Servers',
      value: stats.servers.total,
      icon: Server,
      color: 'text-blue-600 bg-blue-100 dark:text-blue-400 dark:bg-blue-900/30',
      subStats: [
        { label: 'Running', value: stats.servers.running, color: 'text-green-600' },
        { label: 'Stopped', value: stats.servers.stopped, color: 'text-gray-600' },
        { label: 'Error', value: stats.servers.error, color: 'text-red-600' },
      ],
    },
    {
      name: 'Hosts',
      value: stats.hosts.total,
      icon: Cpu,
      color: 'text-purple-600 bg-purple-100 dark:text-purple-400 dark:bg-purple-900/30',
      subStats: [
        { label: 'Online', value: stats.hosts.online, color: 'text-green-600' },
        { label: 'Offline', value: stats.hosts.offline, color: 'text-gray-600' },
        { label: 'Maintenance', value: stats.hosts.maintenance, color: 'text-orange-600' },
      ],
    },
    {
      name: 'Players Online',
      value: stats.players.total,
      icon: Users,
      color: 'text-green-600 bg-green-100 dark:text-green-400 dark:bg-green-900/30',
      subStats: [
        { label: 'Peak Today', value: stats.players.peak, color: 'text-gray-600' },
      ],
    },
    {
      name: 'Backups',
      value: stats.backups.total,
      icon: Database,
      color: 'text-orange-600 bg-orange-100 dark:text-orange-400 dark:bg-orange-900/30',
      subStats: [
        { label: 'Last 24h', value: stats.backups.recent, color: 'text-gray-600' },
      ],
    },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Dashboard</h1>
          <p className="text-muted-foreground">Overview of your Minecraft hosting infrastructure</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm">
            <Activity className="mr-2 h-4 w-4" />
            Refresh
          </Button>
        </div>
      </div>

      {/* Stats Grid */}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        {statCards.map((stat) => (
          <Card key={stat.name}>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-medium">{stat.name}</CardTitle>
              <stat.icon className={cn('h-4 w-4', stat.color)} />
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">{stat.value}</div>
              <div className="flex flex-wrap gap-2 mt-2">
                {stat.subStats.map((sub) => (
                  <Badge key={sub.label} variant="secondary" className={cn('text-xs', sub.color)}>
                    {sub.label}: {sub.value}
                  </Badge>
                ))}
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Recent Servers */}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-7">
        <Card className="md:col-span-4 lg:col-span-4">
          <CardHeader>
            <CardTitle>Recent Servers</CardTitle>
          </CardHeader>
          <CardContent>
            {serversLoading ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
              </div>
            ) : servers && servers.length > 0 ? (
              <div className="space-y-4">
                {servers.slice(0, 5).map((server) => (
                  <div key={server.id} className="flex items-center justify-between p-3 rounded-lg bg-muted/50">
                    <div className="flex items-center gap-3">
                      <Server className="h-5 w-5 text-muted-foreground" />
                      <div>
                        <p className="font-medium">{server.name}</p>
                        <p className="text-sm text-muted-foreground">
                          {server.minecraftVersion} • {server.serverType}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      <Badge
                        variant="outline"
                        className={cn(getStatusColor(server.status), 'capitalize')}
                      >
                        {getStatusLabel(server.status)}
                      </Badge>
                      {server.status === 'running' && (
                        <Button variant="ghost" size="icon" className="h-8 w-8">
                          <Activity className="h-4 w-4" />
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
                {servers.length > 5 && (
                  <Button variant="link" className="w-full justify-center">
                    View all {servers.length} servers
                  </Button>
                )}
              </div>
            ) : (
              <div className="text-center py-8">
                <Server className="h-12 w-12 mx-auto text-muted-foreground/50" />
                <p className="mt-4 text-muted-foreground">No servers yet</p>
                <Button className="mt-4" asChild>
                  <a href="/dashboard/servers/new">Create Server</a>
                </Button>
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="md:col-span-3 lg:col-span-3">
          <CardHeader>
            <CardTitle>Host Status</CardTitle>
          </CardHeader>
          <CardContent>
            {hostsLoading ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
              </div>
            ) : hosts && hosts.length > 0 ? (
              <div className="space-y-3">
                {hosts.slice(0, 5).map((host) => (
                  <div key={host.id} className="flex items-center justify-between p-3 rounded-lg bg-muted/50">
                    <div className="flex items-center gap-3">
                      <Cpu className="h-5 w-5 text-muted-foreground" />
                      <div>
                        <p className="font-medium">{host.name}</p>
                        <p className="text-sm text-muted-foreground">
                          {host.os} • {host.cpuCores}C / {host.ramGb}GB RAM
                        </p>
                      </div>
                    </div>
                    <Badge
                      variant="outline"
                      className={cn(getStatusColor(host.status), 'capitalize')}
                    >
                      {getStatusLabel(host.status)}
                    </Badge>
                  </div>
                ))}
                {hosts.length > 5 && (
                  <Button variant="link" className="w-full justify-center">
                    View all {hosts.length} hosts
                  </Button>
                )}
              </div>
            ) : (
              <div className="text-center py-8">
                <Cpu className="h-12 w-12 mx-auto text-muted-foreground/50" />
                <p className="mt-4 text-muted-foreground">No hosts registered</p>
                <Button className="mt-4" asChild>
                  <a href="/dashboard/hosts/new">Register Host</a>
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Quick Actions */}
      <Card>
        <CardHeader>
          <CardTitle>Quick Actions</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap gap-4">
            <Button asChild>
              <a href="/dashboard/servers/new">
                <Server className="mr-2 h-4 w-4" />
                Create Server
              </a>
            </Button>
            <Button variant="outline" asChild>
              <a href="/dashboard/hosts/new">
                <Cpu className="mr-2 h-4 w-4" />
                Register Host
              </a>
            </Button>
            <Button variant="outline" asChild>
              <a href="/dashboard/backups">
                <Database className="mr-2 h-4 w-4" />
                Manage Backups
              </a>
            </Button>
            <Button variant="outline" asChild>
              <a href="/dashboard/plugins">
                <PlugZap className="mr-2 h-4 w-4" />
                Browse Plugins
              </a>
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}