# SOSELHOST

**Community-powered Minecraft hosting platform** — run Minecraft servers on hardware contributed by your community, managed entirely through a web browser.

## Overview

SOSELHOST allows users to:
- Register their computers as hosting nodes
- View available hosts and their resources
- Start, stop, and manage Minecraft servers
- Access live server console
- Manage files, plugins, and configuration
- Create, download, and restore backups
- Migrate servers between hosts (manual → automatic failover)

**Players connect using the normal Minecraft Java Edition launcher** — no custom client needed.

## Architecture

```
┌─────────────┐     HTTPS/WSS      ┌──────────────────┐
│   Web UI    │ ◄─────────────────► │  Control Plane   │
│  (Next.js)  │                     │  (Cloudflare     │
└─────────────┘                     │   Workers + DO)  │
                                    └────────┬─────────┘
                                             │ mTLS/WSS
                                    ┌────────▼─────────┐
                                    │  Host Agent (Go) │
                                    │  (headless)      │
                                    └────────┬─────────┘
                                             │
                                    ┌────────▼─────────┐
                                    │ Minecraft Server │
                                    │  (Paper/Purpur)  │
                                    └──────────────────┘
```

## Components

| Component | Tech | Purpose |
|-----------|------|---------|
| **Web App** | Next.js 14, TypeScript, Tailwind | Dashboard for all administration |
| **Control Plane** | Hono, Cloudflare Workers, Durable Objects | API, auth, host coordination, leases |
| **Host Agent** | Go 1.22+ | Runs on contributor machines, manages MC server |
| **Database** | PostgreSQL (Neon) | Users, hosts, servers, backups, leases, audit |
| **Backups** | Restic → Cloudflare R2 | Encrypted, deduplicated, incremental |
| **Tunneling** | Playit.gg | Public Minecraft address without port forwarding |

## Quick Start (Development)

### Prerequisites
- Go 1.22+
- Node.js 20+ with pnpm (`npm i -g pnpm`)
- Wrangler CLI (`npm i -g wrangler`)
- Docker + Docker Compose

### Start Local Stack

```bash
# Clone and enter
git clone https://github.com/YOUR_USERNAME/SOSELHOST.git
cd SOSELHOST

# Start PostgreSQL, LocalStack (R2 mock), etc.
docker-compose up -d

# Install dependencies
cd control-plane && pnpm install
cd ../web && pnpm install
cd ../agent && go mod download

# Run database migrations
cd ../control-plane && wrangler d1 migrations apply soselhost --local

# Start development servers (3 terminals)
# Terminal 1: Control Plane
cd control-plane && wrangler dev

# Terminal 2: Web App
cd web && pnpm dev

# Terminal 3: Host Agent (optional, for testing)
cd agent && go run ./cmd/agent --dev --config config.dev.yaml
```

### Access
- Web Dashboard: http://localhost:3000
- Control Plane API: http://localhost:8787
- API Docs: http://localhost:8787/openapi

## Project Structure

```
SOSELHOST/
├── agent/                 # Go Host Agent
│   ├── cmd/agent/         # Entry point
│   ├── internal/          # Private packages
│   │   ├── control/       # Control plane client (WebSocket)
│   │   ├── server/        # Minecraft server management
│   │   ├── backup/        # Restic backup/restore
│   │   ├── monitor/       # Resource monitoring
│   │   └── isolation/     # OS-specific hardening
│   ├── configs/           # Config templates
│   └── go.mod
├── control-plane/         # Cloudflare Workers API
│   ├── src/
│   │   ├── index.ts       # Workers entry point
│   │   ├── routes/        # API route handlers
│   │   ├── durable-objects/ # WebSocket state, leases
│   │   ├── db/            # Database layer (Drizzle ORM)
│   │   ├── auth/          # JWT, RBAC, sessions
│   │   └── services/      # Playit, R2, Restic clients
│   ├── migrations/        # SQL migrations
│   ├── wrangler.toml
│   └── package.json
├── web/                   # Next.js Dashboard
│   ├── src/
│   │   ├── app/           # App Router pages
│   │   │   ├── (auth)/    # Login, register
│   │   │   ├── dashboard/ # Protected dashboard
│   │   │   └── api/       # Next.js API routes (proxy)
│   │   ├── components/    # React components (shadcn/ui)
│   │   ├── lib/           # Utilities, API client
│   │   └── hooks/         # Custom React hooks
│   ├── package.json
│   └── tailwind.config.ts
├── shared/                # Shared code
│   ├── types/             # TypeScript types (API, WebSocket)
│   ├── openapi.yaml       # OpenAPI 3.1 specification
│   └── package.json
├── docs/                  # Documentation
│   ├── architecture.md
│   ├── threat-model.md
│   ├── lease-protocol.md
│   ├── runbooks/
│   └── adr/               # Architecture Decision Records
├── .github/workflows/     # CI/CD
├── docker-compose.yml     # Local development stack
├── CLAUDE.md              # Guidance for Claude Code
└── README.md
```

## Security Highlights

- **No exposed ports** on contributor machines — Agent uses outbound WebSocket only
- **Lease-based ownership** prevents split-brain (two servers writing same world)
- **mTLS + short-lived JWT** for Agent ↔ Control Plane auth
- **Restricted Agent user** — Linux systemd hardening, Windows SACLs
- **Plugin allowlist only** — verified SHA256, no arbitrary JAR execution
- **Encrypted backups** — Restic + age/rage, stored in R2
- **Audit logging** — all privileged actions recorded

## Cost

| Item | Cost |
|------|------|
| Domain | ~$12/year |
| Cloudflare Workers/Pages/R2 | Free tier (generous) |
| Neon PostgreSQL | Free tier (0.5 GB) |
| Playit.gg tunnel | Free |
| **Total** | **~$12/year** |

## Development Phases

1. **Architecture & Security** — Threat model, DB schema, API spec, lease protocol
2. **Single-Host Minecraft** — Agent runs Paper, console, Playit tunnel, backups
3. **Web Dashboard** — Auth, real-time status, console, start/stop/restart
4. **Server Management** — File manager, plugins, config, backup UI
5. **Host Agent Hardening** — Installers, auto-update, isolation, multi-server
6. **Multi-Host & Manual Migration** — Host registry, migration wizard, lease enforcement
7. **Automatic Failover** — Failure detection, auto-migration, chaos testing

*Each phase has strict Go/No-Go criteria. Phase N+1 does not start until Phase N passes.*

## Contributing

1. Read `CLAUDE.md` and `docs/architecture.md`
2. Check existing issues or create a new one
3. Follow the phase gates — don't jump ahead
4. Write tests for new functionality
5. Update documentation with changes

## License

MIT License — see `LICENSE` file.

## Links

- [Architecture Documentation](docs/architecture.md)
- [Threat Model](docs/threat-model.md)
- [Lease Protocol](docs/lease-protocol.md)
- [API Specification](shared/openapi.yaml)