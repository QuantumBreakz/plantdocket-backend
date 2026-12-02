# Repository entry points (docs/scaffolding/backend.md). Needs Node 24 (`nvm use`), pnpm and Docker.
SHELL := /bin/bash
COMPOSE := docker compose -f deploy/compose/compose.yaml
-include .env
export

.PHONY: env doctor install dev-up dev-down dev-reset migrate-dev seed-dev library transfer transfer-worker scanner-up purge-trash verify test e2e

env:
	@test -f .env || cp .env.example .env && echo ".env ready"

doctor:
	@node -e 'if (+process.versions.node.split(".")[0] < 24) { console.error("need Node >= 24, have " + process.version); process.exit(1) }'
	@pnpm -v >/dev/null && docker info >/dev/null && echo "node, pnpm, docker ok"
	@test -f .env || (echo "missing .env: run make env" && exit 1)
	@[ "$$PD_ENVIRONMENT" = dev ] || (echo "PD_ENVIRONMENT must be dev locally" && exit 1)

install:
	pnpm install --frozen-lockfile

dev-up:
	$(COMPOSE) up -d --wait postgres mailpit

dev-down:
	$(COMPOSE) down

dev-reset:
	$(COMPOSE) down -v && $(MAKE) dev-up migrate-dev seed-dev

migrate-dev:
	PD_MIGRATE_URL=$(PD_LIBRARY_MIGRATE_URL) pnpm -s migrate library
	PD_MIGRATE_URL=$(PD_TRANSFER_MIGRATE_URL) pnpm -s migrate transfer

seed-dev:
	pnpm -s seed

library:
	pnpm library

transfer:
	pnpm transfer

transfer-worker:
	pnpm transfer:worker

scanner-up:
	$(COMPOSE) --profile scan up -d --wait clamav

purge-trash:
	pnpm -s library:cli purge-trash

verify:
	pnpm -s typecheck && pnpm -s contract:lint && pnpm -s test

test:
	pnpm -s test

# Browser journeys live in plantdocket-web (pnpm test:browser) against this stack.
e2e:
	@echo "start the stack (make dev-up migrate-dev seed-dev library), then run pnpm test:browser in plantdocket-web"
