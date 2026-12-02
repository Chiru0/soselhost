# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in the SOSELHOST repository.

## Project Overview

SOSELHOST is a community-powered Minecraft hosting platform. Multiple users contribute their computers as hosting nodes, allowing a Minecraft server to run on community-provided hardware instead of traditional paid hosting. All administration happens through a web browser.

**Core principle:** Only ONE node runs the authoritative Minecraft server at a time. Other nodes remain available for migration or failover. World data transfers through consistent backups. Never allow two nodes to write to the same world simultaneously.

## Architecture

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           SOSELHOST CONTROL PLANE                           │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐   │
│  │   Web App    │  │   Auth API   │  │  Host Coord  │  │  Migration   │   │
│  │  (Next.js)   │  │  (JWT + RBAC)│  │  (Leases)    │  │  Controller  │   │
│  └──────┬───────┘  └──────┬───────┘  └──────┬───────┘  └──────┬───────┘   │
│         │                 │                 │                 │            │
│         └─────────────────┼─────────────────┼─────────────────┘            │
│                           ▼                                                 │
│              ┌────────────────────────┐                                   │
│              │   PostgreSQL Database  │                                   │
│              │  (Users, Hosts, Server,│                                   │
│              │   Backups, Leases,     │                                   │
│              │   Audit Logs)          │                                   │
│              └────────────────────────┘                                   │
└─────────────────────────────────┬─────────────────────────────────────────┘
                                  │ HTTPS + mTLS
                                  ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                      SOSELHOST HOST AGENT (Go)                              │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐   │
│  │  Control     │  │  Resource    │  │  Server      │  │  Backup      │   │
│  │  Client      │  │  Monitor     │  │  Manager     │  │  Manager     │   │
│  │  (WebSocket) │  │  (CPU/RAM/   │  │  (start/stop,│  │  (create/    │   │
│  │              │  │   Disk, Net) │  │   console)   │  │   restore)   │   │
│  └──────────────┘  └──────────────┘  └──────────────┘  └──────────────┘   │
└─────────────────────────────────────────────────────────────────────────────┘
```

## Repository Structure

```
SOSELHOST/
├── agent/              # Go Host Agent (headless, Windows + Linux)
├── control-plane/      # Hono API on Cloudflare Workers + Durable Objects
├── web/                # Next.js Dashboard (TypeScript, Tailwind)
├── shared/             # Shared TypeScript types, OpenAPI spec
├── docs/               # Architecture docs, ADRs, threat model, runbooks
├── .github/workflows/  # CI/CD pipelines
├── docker-compose.yml  # Local development stack
├── CLAUDE.md           # This file
└── README.md
```

## Technology Stack

| Component | Technology | Why |
|-----------|------------|-----|
| Frontend | Next.js 14, TypeScript, Tailwind CSS, shadcn/ui | Modern React, great DX, free Vercel/Cloudflare Pages hosting |
| Backend | Hono on Cloudflare Workers, Durable Objects | Free tier generous, edge deployment, native WebSockets |
| Database | PostgreSQL (Neon free tier) | Relational, transactions for leases, RBAC, audit logs |
| Host Agent | Go 1.22+ (single binary) | Cross-platform, small footprint, easy distribution |
| Tunneling | Playit.gg (primary), Cloudflare Tunnel (backup) | No port forwarding, free, TCP support |
| Backups | Restic → Cloudflare R2 (10 GB free) | Encrypted, deduplicated, incremental, S3-compatible |
| Real-time | Cloudflare Durable Objects + WebSockets | Scales horizontally, stateful connections |

## Development Commands

### Prerequisites
- Go 1.22+
- Node.js 20+ (with pnpm)
- Wrangler CLI (`npm i -g wrangler`)
- Docker + Docker Compose (for local DB)

### Local Development

```bash
# Start all services (PostgreSQL, localstack for R2, etc.)
docker-compose up -d

# Run database migrations
cd control-plane && wrangler d1 migrations apply soselhost --local

# Start Control Plane (Workers dev server)
cd control-plane && wrangler dev

# Start Web App
cd web && pnpm dev

# Build Host Agent
cd agent && go build -o bin/soselhost-agent ./cmd/agent

# Run Host Agent (development mode)
cd agent && go run ./cmd/agent --dev --config config.dev.yaml
```

### Testing

```bash
# Run all tests
# Agent
cd agent && go test ./...

# Control Plane
cd control-plane && pnpm test

# Web
cd web && pnpm test && pnpm lint
```

### Building for Production

```bash
# Agent (cross-compile)
cd agent
GOOS=linux GOARCH=amd64 go build -o bin/soselhost-agent-linux-amd64 ./cmd/agent
GOOS=windows GOARCH=amd64 go build -o bin/soselhost-agent-windows-amd64.exe ./cmd/agent

# Control Plane (deploy to Cloudflare)
cd control-plane && wrangler deploy

# Web (deploy to Cloudflare Pages)
cd web && pnpm build && wrangler pages deploy .vercel/output/static
```

## Key Architectural Patterns

### 1. Lease-Based Ownership (Prevents Split-Brain)

The Control Plane grants a **lease** to exactly one host at a time:
- Lease TTL: 30 seconds, renewable every 10s via heartbeat
- Migration: New lease issued ONLY after old host confirms graceful stop + backup upload + checksum verification
- Agent refuses to start server without valid lease token
- Database constraint: `UNIQUE (server_id, status) WHERE status IN ('active', 'transferring')`

### 2. Agent Communication Protocol

- Persistent WebSocket (WSS) from Agent → Control Plane
- mTLS or short-lived JWT (15 min) for authentication
- Heartbeat every 10s with resource metrics
- Commands: `start`, `stop`, `restart`, `console`, `backup`, `restore`, `migrate`
- All responses correlated by `command_id` (UUID)

### 3. Backup Integrity

- Restic repository per server (encrypted with per-server key)
- Backup metadata in DB with SHA256 checksum
- Restore validates checksum before extracting
- Versioned retention: 7 daily, 4 weekly, 12 monthly

### 4. Security Boundaries

- Agent runs as restricted user (Linux: systemd hardening; Windows: dedicated service account + SACLs)
- No shell command execution — only allowlisted actions
- Plugin allowlist only (PaperMC/Modrinth verified SHA256)
- Encrypted backups (Restic + age/rage)
- Audit log for all privileged actions

## Phase Gates (Strict - No Phase N+1 Until Phase N Passes)

| Phase | Focus | Go/No-Go Criteria |
|-------|-------|-------------------|
| 1 | Architecture & Security | Threat model signed off, lease protocol TLA+ verified |
| 2 | Single-Host Minecraft | 30 players, 1 hour, backup restores |
| 3 | Web Dashboard | Full admin workflow via browser only |
| 4 | Server Management | Non-technical admin can manage via UI |
| 5 | Host Agent Hardening | Security audit passes, 1 week unattended |
| 6 | Multi-Host & Manual Migration | Migration drill: Host A → B → players reconnect |
| 7 | Automatic Failover | 10 chaos experiments, 9/10 auto-recover |

## Important Files to Know

- `docs/architecture.md` — Full architecture documentation
- `docs/threat-model.md` — STRIDE analysis, mitigations
- `docs/lease-protocol.md` — State machine, TLA+ spec
- `shared/types/api.ts` — TypeScript API types (source of truth)
- `shared/openapi.yaml` — OpenAPI 3.1 spec
- `agent/cmd/agent/main.go` — Agent entry point
- `control-plane/src/index.ts` — Workers entry point
- `web/src/app/dashboard/layout.tsx` — Dashboard shell

## Cost Targets

**Mandatory:** ~$12/year (domain only)
**Free tier covers:** 30 players, 5 hosts, daily backups
**At scale:** Neon Postgres $19/mo, R2 ~$0.15/mo, Workers $5/mo

## Do NOT Build

- Custom Minecraft launcher or player client
- Fake/placeholder functionality
- Features without tests
- Automatic failover before manual migration works

## When in Doubt

1. Check `docs/` for design decisions
2. Look at `shared/types/api.ts` for API contracts
3. Prefer simplicity over features
4. Security > convenience
5. Ask before implementing unclear requirements