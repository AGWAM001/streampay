# Local Devnet Sandbox

This guide describes how to run a local Stellar devnet sandbox for StreamPay development and testing. The sandbox is a Docker-based quickstart node plus host-side scripts for building, deploying, seeding, and smoke-testing the contract.

> **Status:** draft. These files were written without a Docker/Soroban toolchain in the authoring environment, so they are unverified. Please report issues.

## Prerequisites

- Docker (Docker Desktop or engine) with `docker compose`.
- stellar-cli >= 25.2 (v28.1.0 pinned by this repo).
- Rust with the `wasm32v1-none` target.
- Node.js >= 20 and npm.

Install stellar-cli and Rust via `.devcontainer/postCreate.sh` or the `.gitpod.yml` init steps.

## Start the sandbox

```bash
npm run devnet:up
```

This starts the Stellar quickstart container (`stellar/quickstart:testing`) on `localhost:8000`. The RPC endpoint is `http://localhost:8000/soroban/rpc`.

## Seed demo data

```bash
npm run devnet:seed
```

Builds the contract Wasm, deploys it, creates a demo token, funds test accounts, and opens 10 demo streams. Writes `frontend/.env.local` with the contract id and RPC URL.

## Run smoke checks

```bash
npm run devnet:smoke
```

Checks RPC health, Friendbot, contract config, and (optionally) the frontend.

## Fund an address

```bash
npm run devnet:faucet -- G...
# or
bash scripts/devnet-faucet.sh G...
```

## Stop the sandbox

```bash
npm run devnet:down
```

## Troubleshooting

- If the RPC never becomes ready, wait 30 seconds and retry; quickstart can take ~15 s to boot.
- If seeding fails with "stellar not found", install stellar-cli first (see Prerequisites).
- If the frontend shows no streams, confirm `frontend/.env.local` contains `NEXT_PUBLIC_STREAMING_CONTRACT_ID` and restart `npm run dev`.

## Compose file

The compose definition lives at `infra/docker/docker-compose.devnet.yml`. Edit it to change the quickstart image or ports.
