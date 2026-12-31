# Makefile：前端打包 → 拷入 embed → 编译成单个自包含二进制 codex-webui。

ROOT     := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
BACKEND  := $(ROOT)/backend
FRONTEND := $(ROOT)/frontend
EMBED    := $(BACKEND)/internal/webui/embed
OUT      := $(ROOT)/bin/codex-webui

V ?= 0.1.0

GOFLAGS := -buildvcs=false
export GOFLAGS

.PHONY: all build release frontend test test-backend test-frontend vet fmt clean

.NOTPARALLEL:

all: build

build: frontend ## 开发构建（默认）
	go build -C $(BACKEND) -ldflags "-X main.version=$(V)" -o $(OUT) ./cmd/codexwebui

release: frontend ## 发布构建（裁剪符号）
	go build -C $(BACKEND) -ldflags "-s -w -X main.version=$(V)" -o $(OUT) ./cmd/codexwebui

frontend: ## 构建前端并拷到 embed/
	cd $(FRONTEND) && npm run build
	rm -rf $(EMBED)/*
	cp -r $(FRONTEND)/dist/. $(EMBED)/

test-backend: ## 后端单测
	go test -C $(BACKEND) ./...

test-frontend: ## 前端单测 + 类型检查
	cd $(FRONTEND) && npx vitest run --environment node && npm run type-check

test: test-backend test-frontend

vet:
	go vet -C $(BACKEND) ./...

fmt:
	gofmt -w $(BACKEND)/cmd $(BACKEND)/internal

clean: ## 清理产物（保留 .gitkeep 使 go:embed 仍可编译）
	rm -rf $(ROOT)/bin $(FRONTEND)/dist
	find $(EMBED) -mindepth 1 ! -name '.gitkeep' -delete
