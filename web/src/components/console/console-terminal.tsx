'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useToast } from '@/hooks/use-toast';
import { useContext } from 'react';
import { AuthContext } from '@/app/providers';

import {
  xterm,
  FitAddon,
  xtermCss,
  WebLinksAddon,
} from 'xterm/css';
import { Terminal } from 'xterm-js';
import 'xterm-js/xterm.css';
import { FitAddon as FitAddonComponent } from 'xterm-addon-fit';
import { useDimensions } from '@react-hook/resize';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { useState as useReactState } from 'react';

interface ConsoleCommandRequest {
  command: string;
}

interface ConsoleServerInfo {
  id: string;
  name: string;
  status: string;
}

export default function ConsoleTerminal({
  serverId,
  serverName,
}: {
  serverId: string;
  serverName: string;
}) {
  const { data: session } = useContext(AuthContext);
  const [inputValue, setInputValue] = useReactState('');
  const [isConnected, setIsConnected] = useReactState(false);
  const [showScroll, setShowScroll] = useReactState(true);
  const terminalRef = useRef<any>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  // Query server status
  const { data: server, isLoading } = useQuery({
    queryKey: ['server', serverId],
    queryFn: () => api.getServer(serverId),
  });

  // Send console command
  const { mutateAsync: sendCommand, isPending } = useMutation({
    mutationFn: (command: string) => {
      if (!command.trim()) return;
      return api.sendConsoleCommand(serverId, command);
    },
    onSuccess: () => {
      setInputValue('');
    },
    onError: (error: any) => {
      toast({
        title: 'Command failed',
        description: error?.message || 'Unknown error',
        variant: 'destructive',
      });
    },
  });

  // Initialize terminal when server status is running
  useEffect(() => {
    if (!server || server.status !== 'running') {
      setIsConnected(false);
      return;
    }

    setIsConnected(true);

    // Initialize xterm.js terminal
    const initTerminal = () => {
      if (!terminalRef.current) return;

      const term = new xterm.Terminal({
        cursorBlink: true,
        theme: {
          foreground: '#c0c5ce',
          background: '#1e2127',
          cursor: '#c0c5ce',
        },
        fontFamily: '"SF Mono", "Roboto Mono", "Droid Sans Mono", "Liberation Mono", Consolas, "Courier New", monospace',
        fontSize: 12,
        scrollback: 1000,
      });

      terminalRef.current.loadAddon(FitAddonComponent);
      terminalRef.current.open(term);

      // Fit terminal to container
      term.loadAddon(FitAddonComponent);
      (term as any).fit();

      // Send initial resize
      const resize = () => {
        if (term && term.screen) {
          term.resize(terminalRef.current.clientWidth, terminalRef.current.clientHeight);
        }
        requestAnimationFrame(resize);
      };
      resize();
      window.addEventListener('resize', resize);

      // Handle form submission
      const form = terminalRef.current.closest('form') as HTMLFormElement | null;
      if (form) {
        form.addEventListener('submit', (e: Event) => {
          e.preventDefault();
          const input = form.querySelector('input') as HTMLInputElement | null;
          if (input && input.value) {
            const command = input.value.trim();
            sendCommand(command);
            if (input) input.value = '';
          }
        });
      }

      // Listen for terminal output via query updates
      // The console output is pushed via WebSocket from the Durable Object
      // We'll poll the API for now, or use the query mechanism
    };

    if (terminalRef.current) {
      initTerminal();
    }
  }, [server, sendCommand, serverId]);

  // Poll for console output (since WebSocket integration would need additional setup)
  useEffect(() => {
    if (!isConnected || isLoading || !terminalRef.current) return;

    const pollConsole = setInterval(async () => {
      try {
        // Poll the API for recent console output
        // In a full implementation, this would come via WebSocket from the Durable Object
        const response = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/api/v1/servers/${serverId}/console/output`, {
          headers: {
            Authorization: `Bearer ${session?.accessToken}`,
          },
        });
        if (response.ok) {
          const data = await response.json();
          // Update terminal if we have output
          if (data.output && terminalRef.current) {
            // @ts-ignore
            terminalRef.current.write(data.output);
          }
        }
      } catch (err) {
        // Ignore polling errors
      }
    }, 2000);

    return () => clearInterval(pollConsole);
  }, [isConnected, isLoading, serverId, session?.accessToken, terminalRef, sendQuery]);

  if (!isConnected || isLoading) {
    return (
      <Card className="h-64 flex items-center justify-center">
        <CardHeader>
          <CardTitle>{serverName} Console</CardTitle>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex items-center justify-center py-8">
              <span className="animate-spin h-8 w-8 mr-2" />
              Loading server...
            </div>
          ) : (
            <div className="text-center text-muted-foreground">
              <p>Server is {server?.status === 'running' ? 'running' : 'stopped'}</p>
              <p className="mt-2">Start the server to open the console</p>
            </div>
          )}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="h-[600px]">
      <CardHeader className="flex flex-col sm:flex-row gap-2">
        <CardTitle className="flex-1">Console: {serverName}</CardTitle>
      </CardHeader>

      <CardContent>
        {/* Terminal display area */}
        <div ref={terminalRef} className="h-[400px] w-full rounded-lg bg-dark/50 text-green-400 overflow-auto">
          <div className="p-4 text-sm">
            <span className="text-muted-foreground">Connecting to console...</span>
          </div>
        </div>

        {/* Input area */}
        <div className="mt-4 flex gap-2">
          <form
            className="flex-grow"
            onSubmit={(e) => {
              e.preventDefault();
              const input = document.querySelector(
                'input[type="text"]'
              ) as HTMLInputElement | null;
              if (input && input.value.trim()) {
                sendCommand(input.value.trim());
              }
            }}
          >
            <input
              type="text"
              placeholder="Enter command (e.g., say Hello, op PlayerName)"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              disabled={isPending}
              className="flex-1 border rounded-l-lg py-2 px-3 focus outline-none"
              disabled={!isConnected}
            />
            <Button
              type="submit"
              variant="secondary"
              size="sm"
              className="flex-shrink-0 rounded-r-lg py-2 px-4"
              disabled={!isConnected || isPending}
            >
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
              Run
            </Button>
          </form>
        </div>
      </CardContent>
    </Card>
  );
}

/* Terminal CSS */
const terminalStyles = `
  .xterm {
    font-family: 'SF Mono', 'Roboto Mono', monospace !important;
    font-size: 12px !important;
    background-color: #1e2127 !important;
    color: #c0c5ce !important;
  }
  .xterm .cursor {
    border-left: 2px solid #c0c5ce !important;
  }
`;

// Inject styles
useEffect(() => {
  const style = document.createElement('style');
  style.textContent = terminalStyles;
  document.head.appendChild(style);
  return () => style.remove();
}, []);
