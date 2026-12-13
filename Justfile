default:
    @just --list

# --- On-chain (Aiken) ---
build-on-chain:
    @echo '{{BOLD + CYAN}}▶ on-chain · building · Aiken{{NORMAL}}'
    @just -f on-chain/Justfile build

test-on-chain:
    @echo '{{BOLD + CYAN}}▶ on-chain · testing · Aiken{{NORMAL}}'
    @just -f on-chain/Justfile test

build-reader:
    @aiken check -D -s

test-reader:
    @aiken check -D

# --- Off-chain (MeshJS) ---
build-off-chain:
    @echo '{{BOLD + CYAN}}▶ off-chain · building · MeshJS{{NORMAL}}'
    @just -f off-chain/Justfile build

test-off-chain:
    @echo '{{BOLD + CYAN}}▶ off-chain · testing · MeshJS{{NORMAL}}'
    @just -f off-chain/Justfile test

frontend:
    @just -f off-chain/Justfile frontend

# --- Devnet (Yaci DevKit) ---
build-devnet:
    @just -f devnet/Justfile build

test-integration: build-on-chain
    @echo '{{BOLD + CYAN}}▶ devnet · integration test · Yaci DevKit{{NORMAL}}'
    @just -f devnet/Justfile -- test just -f ../off-chain/Justfile test-integration

# --- Aggregate tasks ---
build: build-on-chain build-reader build-off-chain build-devnet
    @echo '{{BOLD + GREEN}}✓ Build complete{{NORMAL}}'

test: build-on-chain test-reader test-on-chain test-off-chain test-integration
    @echo '{{BOLD + BLACK + BG_GREEN}}  ✓  Test commands completed  {{NORMAL}}'

clean:
    @rm -rf build/
    just -f devnet/Justfile clean
    just -f on-chain/Justfile clean
    just -f off-chain/Justfile clean
    @echo '{{BOLD + GREEN}}✓ Clean complete{{NORMAL}}'
