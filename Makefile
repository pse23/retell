# Everyday commands. Run `make` on its own to list them.

COMPOSE := docker compose --profile anki
DATA_VOLUME := $(notdir $(CURDIR))_retell-data

.DEFAULT_GOAL := help
.PHONY: help dev up down restart logs ps test backup local

help: ## List the commands
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "} {printf "  make %-8s %s\n", $$1, $$2}'

dev: ## Build, start, show logs, and apply code changes as you save (Ctrl+C stops)
	$(COMPOSE) up --build --watch

up: ## Build and start in the background
	$(COMPOSE) up -d --build

down: ## Stop the containers; your data volumes are kept
	$(COMPOSE) down

restart: ## Restart Retell without rebuilding
	$(COMPOSE) restart retell

logs: ## Follow Retell's log
	$(COMPOSE) logs -f retell

ps: ## Show the containers
	$(COMPOSE) ps

test: ## Run the tests
	npm test

backup: ## Copy Retell's data volume to ~/retell-backup-<date>.tgz
	docker run --rm -v $(DATA_VOLUME):/data -v "$$HOME":/out alpine tar czf /out/retell-backup-$$(date +%Y%m%d-%H%M%S).tgz -C /data .

local: ## Run without Docker, restarting when server code changes
	node --watch-path=server --disable-warning=ExperimentalWarning server/index.js
