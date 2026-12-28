BINARY := hatod
OUT_DIR := bin
VERSION ?= 0.1.0
COMMIT := $(shell git rev-parse --short HEAD 2>/dev/null || echo dev)
BUILD_TIME := $(shell date -u +%Y-%m-%dT%H:%M:%SZ)
LDFLAGS := -s -w \
	-X github.com/0x33a/Hato/hatod/internal/version.Version=$(VERSION) \
	-X github.com/0x33a/Hato/hatod/internal/version.Commit=$(COMMIT) \
	-X github.com/0x33a/Hato/hatod/internal/version.BuildTime=$(BUILD_TIME)

.PHONY: build build-linux-amd64 build-linux-arm64 test test-race fmt-check vet lint tidy clean

build:
	@mkdir -p $(OUT_DIR)
	CGO_ENABLED=0 go build -trimpath -ldflags="$(LDFLAGS)" -o $(OUT_DIR)/$(BINARY) ./cmd/hatod

build-linux-amd64:
	@mkdir -p $(OUT_DIR)
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="$(LDFLAGS)" -o $(OUT_DIR)/$(BINARY)-linux-amd64 ./cmd/hatod

build-linux-arm64:
	@mkdir -p $(OUT_DIR)
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="$(LDFLAGS)" -o $(OUT_DIR)/$(BINARY)-linux-arm64 ./cmd/hatod

test:
	go test -v -count=1 ./...

test-race:
	go test -race -count=1 ./...

fmt-check:
	@UNFORMATTED="$$(gofmt -l .)"; \
	if [ -n "$$UNFORMATTED" ]; then \
		echo "Unformatted Go files (run gofmt -w .):"; \
		printf '%s\n' "$$UNFORMATTED"; \
		exit 1; \
	fi

vet:
	go vet ./...

lint: fmt-check vet
	@if command -v golangci-lint >/dev/null 2>&1; then \
		golangci-lint run ./...; \
	else \
		echo "[lint:go] WARN: golangci-lint not found on PATH; ran gofmt -l and go vet only." >&2; \
	fi

tidy:
	go mod tidy

clean:
	rm -rf $(OUT_DIR)
