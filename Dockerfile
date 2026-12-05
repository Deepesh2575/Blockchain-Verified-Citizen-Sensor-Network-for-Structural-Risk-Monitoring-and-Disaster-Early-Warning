# Reproducible Research Artifact & Gateway Environment
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    TF_ENABLE_ONEDNN_OPTS=0 \
    TF_CPP_MIN_LOG_LEVEL=2

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip python3-venv curl ca-certificates build-essential pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*

# Install Rust toolchain to compile rust-physics-engine twin_service cleanly
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
ENV PATH="/root/.cargo/bin:${PATH}"

WORKDIR /workspace

# 1. Python ML dependencies
COPY ml-training/requirements.txt ./ml-training/requirements.txt
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/venv/bin/pip install --no-cache-dir -r ./ml-training/requirements.txt
ENV PATH="/opt/venv/bin:${PATH}"

# 2. Node gateway dependencies
COPY backend-gateway/package*.json ./backend-gateway/
RUN cd backend-gateway && npm ci

# 3. Blockchain / Hardhat dependencies
COPY blockchain/package*.json ./blockchain/
RUN cd blockchain && npm ci

# 4. Copy workspace sources & compile Rust FFT / Modal binary
COPY . .
RUN cd backend-digital-twin/rust-physics-engine && cargo build --release --bin twin_service

EXPOSE 4000
CMD ["node", "backend-gateway/src/server.js"]
