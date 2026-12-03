# Every repeatable operation in this package is a target here. A new kind of command gets a
# target with a `## description`, and the logic goes in scripts/ once it is longer than a line.

SHELL := /bin/bash

.DEFAULT_GOAL := help

##@ Develop

help: ## List targets
	@grep -hE '^(##@|[a-zA-Z0-9_.-]+:.*##)' $(MAKEFILE_LIST) | \
		awk 'BEGIN{FS=":.*## "} /^##@/{printf "\n%s\n", substr($$0,5); next} {printf "  %-12s %s\n", $$1, $$2}'

install: ## Install dev dependencies (TypeScript and Node types)
	npm install

build: ## Compile src/ to dist/ and link the herald bin (node cannot run .ts under node_modules)
	bash scripts/build.sh

##@ Verify

check: build ## Build, then typecheck and run the offline tests (no network)
	npx tsc --noEmit && node --test "test/**/*.test.ts"
