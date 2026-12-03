import React from 'react';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';

const ArchitectureDiagram = () => {
  return (
    <div className="p-8 bg-background text-foreground space-y-8">
      <h2 className="text-2xl font-bold">SOSELHOST Architecture</h2>

      <div className="flex gap-8 items-start justify-center">
        {/* Control Plane */}
        <Card className="w-80 border-2 border-primary">
          <CardHeader className="bg-primary/10">
            <CardTitle className="text-center text-primary">Control Plane (Cloudflare)</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4 pt-4">
            <div className="grid grid-cols-2 gap-2 text-sm">
              <div className="p-2 border rounded">Web App (Next.js)</div>
              <div className="p-2 border rounded">Auth API (JWT)</div>
              <div className="p-2 border rounded">Host Coord</div>
              <div className="p-2 border rounded">Migration Controller</div>
            </div>
            <div className="p-2 border rounded bg-secondary text-center">PostgreSQL (Neon)</div>
          </CardContent>
        </Card>

        {/* Connection */}
        <div className="flex flex-col items-center justify-center pt-20">
          <div className="h-16 w-px bg-muted-foreground/50"></div>
          <div className="text-xs font-bold my-2 text-muted-foreground">HTTPS + mTLS</div>
          <div className="h-16 w-px bg-muted-foreground/50"></div>
        </div>

        {/* Host Agent */}
        <Card className="w-80 border-2 border-secondary">
          <CardHeader className="bg-secondary/10">
            <CardTitle className="text-center">Host Agent (Go Binary)</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4 pt-4">
            <div className="grid grid-cols-2 gap-2 text-sm">
              <div className="p-2 border rounded">WebSocket Client</div>
              <div className="p-2 border rounded">Resource Monitor</div>
              <div className="p-2 border rounded">Server Manager</div>
              <div className="p-2 border rounded">Backup Manager</div>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="mt-8 p-4 bg-muted rounded-lg text-sm">
        <h3 className="font-bold mb-2">Data Flow Summary:</h3>
        <ul className="list-disc ml-6 space-y-1">
          <li><strong>Control Plane</strong> manages the state in PostgreSQL and orchestrates migrations via Durable Objects.</li>
          <li><strong>Host Agent</strong> maintains a persistent WebSocket connection to the Control Plane for real-time control.</li>
          <li><strong>Heartbeats</strong> (every 10s) sync resources and server status from Agents to Control Plane.</li>
          <li><strong>Leases</strong> (30s TTL) ensure only one host has authority over a specific Minecraft server at any time.</li>
        </ul>
      </div>
    </div>
  );
};

export default ArchitectureDiagram;
