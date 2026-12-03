'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useToast } from '@/hooks/use-toast';
import { AuthContext } from '@/app/providers';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';

interface ConsoleCommand {
  command: string;
}

interface ConsoleOutput {
  output: string;
  exitCode: number | null;
}

export default function ConsoleView({
  serverId,
  serverName,
}: {
  serverId: string;
  serverName: string;
}) {
  const { data: session } = useContext(AuthContext);
  const [inputValue, setInputValue] = useState('');
  const [output, setOutput] = useState<string>('');
  const [isRunning, setIsRunning] = useState(false);
  const terminalRef = useRef<any>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  // Get server status
  const { data: server, isLoading } = useQuery({
    queryKey: ['server', serverId],
    queryFn: () => api.getServer(serverId),
    enabled: !!serverId,
  });

  // Send console command
  const handleSendCommand = async (command: string) => {
    if (!command.trim()) return;
    setIsRunning(true);
    try {
      const result = await api.sendConsoleCommand(serverId, command);
      setOutput(prev => prev + `$ ${command}\n${result.output}\n`);
      setInputValue('');
    } catch (error: any) {
      toast({
        title: 'Command failed',
        description: error?.message || 'Unknown error',
        variant: 'destructive',
      });
    } finally {
      setIsRunning(false);
    }
  };

  // Poll for console output updates
  useEffect(() => {
    if (!server || server.status !== 'running') {
      setOutput('Server is not running. Start the server to enable console.');
      return;
    }

    // Initial poll
    const pollConsole = async () => {
      try {
        const result = await api.sendConsoleCommand(serverId, 'list players');
        setOutput(prev => prev + `>>> ${result.output}\n`);
      } catch (err) {
        // Server may have changed state
      }
    };

    pollConsole();

    const interval = setInterval(pollConsole, 3000);
    return () => clearInterval(interval);
  }, [server, serverId]);

  if (!server) {
    return (
      <Card className="h-64">
        <CardHeader>
          <CardTitle>Console: {serverName}</CardTitle>
        </Header>
        <CardContent>Loading server info...</CardContent>
      </Card>
    );
  }

  if (isLoading) {
    return (
      <Card className="h-64">
        <CardHeader>
          <CardTitle>Console: {serverName}</CardTitle>
        </Header>
        <CardContent>
          <div className="flex items-center justify-center py-8">
            <span className="animate-spin h-8 w-8 mr-2" />
            Starting server...
          </div>
        </CardContent>
      </Card>
    );
  }

  if (server.status !== 'running') {
    return (
      <Card className="h-64">
        <CardHeader>
          <CardTitle>Console: {serverName}</CardTitle>
        </Header>
        <CardContent>
          <p className="text-center text-muted-foreground mb-4">
            Server is {server.status}. Start the server to open the console.
          </p>
          <div className="flex justify-center">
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
    <Card className="h-[500px]">
      <CardHeader className="flex flex-col sm:flex-row justify-between">
        <CardTitle>Console: {serverName}</CardTitle>
        <div className="text-sm text-muted-foreground">
          {output.length > 0 ? `${output.length} lines` : 'No output yet'}
        </div>
      </CardHeader>

      <CardContent>
        <div
          ref={terminalRef}
          className="h-[300px] w-full rounded-lg bg-dark/50 text-green-400 overflow-auto border border-muted/30"
        >
          <div className="p-4 text-sm whitespace-pre-wrap">
            {output}
          </div>
        </div>

        <div className="mt-4 flex gap-2">
          <input
            type="text"
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            placeholder="Type command..."
            className="flex-1 border rounded-l-lg py-2 px-3 focus-outline-none"
            disabled={isRunning}
          />
          <Button
            onClick={() => handleSendCommand(inputValue)}
            variant="secondary"
            size="sm"
            disabled={!inputValue.trim() || isRunning}
          >
            {isRunning ? 'Sending...' : 'Run'}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
