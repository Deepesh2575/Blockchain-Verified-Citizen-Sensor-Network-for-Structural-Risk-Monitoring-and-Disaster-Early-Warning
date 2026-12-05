# Changelog

All notable changes for each engineering phase are documented here.

## Phase 8 — Honest Dashboard, Advisory LLM Validation & Labelled Simulators

### Changed
- **Advisory LLM Validation & Prompt Hardening ([llmValidation.ts](my-app/lib/llmValidation.ts), [agents/route.ts](my-app/app/api/agents/route.ts), [chat/route.ts](my-app/app/api/chat/route.ts))**:
  - Replaced unvalidated raw JSON prompt interpolation with strict server-verified numeric/enum extraction (`sanitizeStructuredTelemetry`) stripping untrusted device strings.
  - Added output schema validators (`validateAgentSuggestions`, `validateChatReply`) that reject fabricated real-world execution claims (e.g., `"42 beds reserved"`, `"Tx ... submitted"`, `"evacuation sms sent"`) and attach `advisoryNotice: "AI suggestion, not an executed action"` + `executed: false` on every response.
- **Image-Required Gemini Vision Triage ([genAIVision.js](backend-gateway/src/genAIVision.js), [server.js](backend-gateway/src/server.js))**:
  - Removed GPS-only rubble hallucinations; `analyzeRubble` now requires a real uploaded JPEG/PNG/WebP image (`64 B .. 5 MB`) and validates Gemini Vision JSON outputs with `VisionAssessmentSchema`. When no image is supplied, returns `{ analyzed: false, reason: "NO_IMAGE_PROVIDED" }`.
  - Added authenticated `POST /api/vision/analyze-rubble` endpoint with a route-isolated `7mb` JSON parser while keeping the global `32kb` limit on all other routes.
- **Simulator Integrations ([droneDispatchMock.js](backend-gateway/src/droneDispatchMock.js), [evacuationSim.js](backend-gateway/src/evacuationSim.js), [satelliteTracker.js](backend-gateway/src/satelliteTracker.js))**:
  - Labelled drone (`PX4_GAZEBO_HOOK` with optional `PX4_SIM_WEBHOOK_URL`), evacuation (`SYNTHETIC_CROWD_FLOW_SIM`), and satellite orbital scan (`SYNTHETIC_TLE_ORBITAL_SIM`) modules explicitly with `simulation: true`, gating `/api/evacuation-routes` and `/api/satellite-scan` behind `SIMULATION=true` (returning `501 SIMULATION_DISABLED` otherwise).
- **Dashboard Honesty & `SIMULATION` Badges ([page.tsx](my-app/app/page.tsx), [types.ts](my-app/lib/command/types.ts))**:
  - Removed synthetic `Math.sin` PGA/frequency charts, removed ultrasonic micro-crack claims, replaced fake `SENSORS` mock nodes (`124 Nodes`) with live `commandState.sensors`, wired real image upload triage in `DRONE VIEW`, added visible `SIMULATION` badges across drone/AR/BLE schematic views and unconfigured AI modes, and displayed explicit `"AI suggestion, not an executed action"` notices.

### Real vs. Simulated After Phase 8
- **Real**: Sanitized advisory LLM schema/prompt pipeline; uploaded-image multimodal vision route (`POST /api/vision/analyze-rubble`); live server-verified telemetry in `OVERVIEW`, `SENSORS`, `ANALYTICS`, `LEDGER`, and `TOKENOMICS` tabs.
- **Explicitly Labelled Simulation**: Drone (`PX4_GAZEBO_HOOK`), evacuation (`SYNTHETIC_CROWD_FLOW_SIM`), satellite TLE (`SYNTHETIC_TLE_ORBITAL_SIM`), schematic BLE topology preview, and offline `GEMINI_API_KEY`-unset advisory template fallbacks all carry `simulation: true` / visible `SIMULATION` UI badges.
- **Remaining Phase**: **Phase 9 (Evaluation & Reproducibility)** — unified `/eval` pipeline, reproducible figure/table scripts, Dockerfile/Compose, and Makefile (`make eval`, `make test`).

### Verification
- `backend-gateway` (`npm test`): **24/24 passed** (`phase8_advisory_sim`: 3, covering no-image rejection, image validation, `SIMULATION=true/false` gating, prompt-injection stripping, and execution-claim rejection).
- `blockchain` (`npm test`): **5/5 passed**.
- `my-app`: `npx tsc --noEmit` exited **0**.

## Phase 7 — Server-Side Quality-Weighted Incentives & Anti-Gaming Analysis

### Changed
- **Quality-Weighted, Consensus-Confirmed Incentive Engine ([incentiveEngine.js](backend-gateway/src/incentiveEngine.js))**:
  - Replaced client-side uptime counters and hardcoded tokenomics stubs with server-computed **ATR** rewards derived strictly from attested hardware tier ($w_{\text{att}}$), multi-cell consensus confirmation ($N_{\text{eff}} \ge 1.5$, $\ge 2$ distinct micro-cells, confidence $\ge 0.45$), Rust FFT/modal spectral quality ($w_{\text{quality}}$), per-device epoch diminishing returns (`maxRewardedPerDeviceEpoch = 4`), and fixed micro-cell pool splitting (`maxCellPoolPerEventAtr = 4.0`).
  - Solo uncorroborated alarms earn `0.0 ATR`; cyber-physical tampering or Proof-of-Location / P-wave contradictions incur `0.0 ATR` plus `-15.0 ATR` slash.
- **On-Chain ERC-20 Settlement Vault ([SensorIncentiveVault.sol](blockchain/contracts/SensorIncentiveVault.sol), [deploy.js](blockchain/scripts/deploy.js))**:
  - Added role-gated (`DISTRIBUTOR_ROLE`, `PAUSER_ROLE`), `ReentrancyGuard`-protected `SensorIncentiveVault` settling `ReliefToken` (ERC-20) epoch rewards via OpenZeppelin sorted-pair Keccak-256 Merkle proofs (`claimEpochReward`).
- **Gateway SQLite Ledger & Dashboard Tokenomics ([db.js](backend-gateway/src/db.js), [server.js](backend-gateway/src/server.js), [page.tsx](my-app/app/page.tsx))**:
  - Persisted `reward_ledger` in SQLite on `/api/ingest` and added authenticated endpoints `GET /api/incentives/summary` and `GET /api/incentives/gaming-analysis`.
  - Replaced hardcoded UI values in `my-app/app/page.tsx` (`userTokenBalance = 148.5`, `452109`, fake leaderboard rows, and `500 SCT` fake claim button) with live pseudonymized gateway ledger metrics and a `SIMULATION`-badged anti-gaming payoff table.

### Real vs. Simulated After Phase 7
- **Now Real**: Server-side SQLite `reward_ledger` computed on every verified ingest from hardware attestation tier, spatial-temporal quorum, and spectral quality; ERC-20 `ReliefToken` + `SensorIncentiveVault` smart contract epoch claims verified in Hardhat.
- **Explicitly Labelled Simulation**: Game-theoretic cost/profitability sweep (`runIncentiveGamingAnalysis`) models hardware/Sybil operating costs analytically (`costHonestDevice = 1.25 ATR`, `costSybilDevice = 2.50 ATR`) and carries `simulation: true` / UI `SIMULATION` badge.
- **Still Pending Later Phases**: Remaining dashboard & advisory LLM sanitization/simulation badges (Phase 8); full paper evaluation harness & reproducible Makefile/Docker pipeline (Phase 9).

### Verification & Metrics
- **Gaming Simulation (`runIncentiveGamingAnalysis`)**:
  - Honest attested contributor: `gross = 9.0489 ATR`, `netProfit = +7.7989 ATR` (`SUSTAINABLE_HONEST`).
  - Solo fake-quake spoofer: `gross = 0 ATR`, `netProfit = -2.50 ATR` (`UNPROFITABLE_BLOCKED`).
  - High-frequency spammer post-cap marginal return: `0.2722 ATR`, `netProfit = -2.2278 ATR` (`UNPROFITABLE_CAPPED`).
  - Collusion ring ($k=2..20$ in one micro-cell): stealth capped `netProfit = -1.00 ATR` (`k=2`) down to `-46.00 ATR` (`k=20`); tamper/contradiction slashed `netProfit = -35.00 ATR` (`k=2`) down to `-350.00 ATR` (`k=20`).
- **Test Suites**:
  - `blockchain` (`npm test`): **5/5 passed** (`phase6_contracts`: 4, `phase7_incentive_vault`: 1).
  - `backend-gateway` (`npm test`): **21/21 passed** (`phase1_trust`: 5, `phase2_consensus`: 3, `phase4_federated`: 3, `phase5_twin`: 5, `phase6_gateway`: 2, `phase7_incentives`: 3).
  - `my-app`: `npx tsc --noEmit` exited **0**.

## Phase 6 — Blockchain Contracts, Batched Merkle Anchoring & Groth16 Verifier

### Changed
- **Hardened Parametric Insurance, Escrowed Token & Registry ([ParametricInsurance.sol](blockchain/contracts/ParametricInsurance.sol), [ReliefToken.sol](blockchain/contracts/ReliefToken.sol))**:
  - Replaced single-EOA `authorityGateway` and overwriteable string mapping with `bytes32` event/zone IDs, fixed-point basis-point risk scores (`0..10000 bps`), `AccessControl` roles (`ORACLE_ROLE`, `REGISTRAR_ROLE`, `PAUSER_ROLE`), `Pausable`, and `ReentrancyGuard`.
  - Enforced `EventAlreadyTriggered(eventId)` check across both `submitOracleVote` and atomic `triggerWithOracleSignatures` ($k$-of-$n$ EIP-191 oracle quorum), eliminating the double-trigger bug.
  - Added ERC-20 `ReliefToken` escrow accounting (`fundEscrow`, `availableEscrow()`), citizen policy registry with pre-event timestamp eligibility, and pull-payment `claimPayout(eventId)` protected by `ReentrancyGuard`.
  - Restricted [hardhat.config.js](blockchain/hardhat.config.js) and [deploy.js](blockchain/scripts/deploy.js) to local EVM / public testnets (Sepolia `11155111`, Amoy `80002`), explicitly rejecting mainnet chain IDs.
- **Batched Merkle Anchoring & Inclusion Proof API ([MerkleEventAnchor.sol](blockchain/contracts/MerkleEventAnchor.sol), [merkleAnchor.js](backend-gateway/src/merkleAnchor.js), [merkleVerify.ts](my-app/lib/merkleVerify.ts))**:
  - Added `MerkleEventAnchor` verifying OpenZeppelin sorted-pair Keccak-256 inclusion proofs on-chain (`verifyEventInclusion`) and `merkle_batches` SQLite storage + authenticated gateway routes (`POST /api/merkle/anchor-batch`, `GET /api/merkle/batches`, `GET /api/merkle/proof/:eventId`, `POST /api/blockchain/trigger`).
  - Wired client-side Keccak-256 Merkle proof verification into the `LEDGER` tab of [page.tsx](my-app/app/page.tsx).
- **Real Groth16 BN254 Circuit & On-Chain Verifier ([anomaly.circom](blockchain/circuits/anomaly.circom), [setup_zk.mjs](blockchain/scripts/setup_zk.mjs), [Groth16Verifier.sol](blockchain/contracts/Groth16Verifier.sol), [ZKVerifier.sol](blockchain/contracts/ZKVerifier.sol))**:
  - Compiled `AnomalyThresholdProof` (`432` R1CS constraints proving `metricBps >= thresholdBps` with MiMC7-32 nullifier + reading commitment) via `circom 2.1.9` + `snarkjs 0.7.5`, exported BN254 `Groth16Verifier.sol`, and wrapped replay protection (`usedNullifiers`) in `ZKVerifier.sol`.

### Real vs. Simulated After Phase 6
- **Now Real**: Audited `ParametricInsurance` ($k$-of-$n$ oracle quorum, escrow, citizen registry, pull-payment, reentrancy/pause guards); batched `MerkleEventAnchor` + gateway API + in-browser Keccak-256 verifier; compiled Circom Groth16 verifier verified on EVM.
- **Explicit Scoping / Testnet Note**: Without `BLOCKCHAIN_RPC_URL` + contract env vars configured at runtime, gateway Merkle batching stores cryptographic trees locally with honest `anchorStatus: "LOCAL_MERKLE_ONLY"` (never faking a tx hash). Groth16 proving latency was benchmarked in Node WASM (`342.4 ms` mean); physical Android WebView/device timing requires a connected Android device.
- **Still Pending Later Phases**: Quality-weighted incentive rewards & gaming simulation (Phase 7), full dashboard/LLM cleanup (Phase 8), and paper evaluation harness (Phase 9).

### Verification & Measurements
- `blockchain` (`npx hardhat test`): **4/4 passed** (k-of-n quorum, duplicate `eventId` rejection, access control, pausability, pull-payment eligibility, `CallbackReliefToken` reentrancy attack test, Merkle anchor + inclusion verification, Groth16 on-chain verify + replay + below-threshold rejection).
  - **Measured EVM Gas**: `2-of-3 Parametric Trigger` = `254,098 gas`; `Single-event anchor` = `147,264 gas` vs. `Batch(N=64) anchor` = `147,264 gas` (**`2,301.0 gas/event`**, **64.0× amortization** over N=64 events, local EVM confirmation **`2.08 ms`**); `Groth16 on-chain verify` = `281,587 gas` (host WASM mean proving time **`342.4 ms`**).
- `backend-gateway` (`npm test`): **18/18 passed** (`phase1_trust`: 5, `phase2_consensus`: 3, `phase4_federated`: 3, `phase5_twin`: 5, `phase6_gateway`: 2).
- `my-app` (`npx tsc --noEmit`): exited **0**.

## Phase 5 — Operational Modal Identification & Structural Digital Twin

### Changed
- **Compiled Rust FFT & Modal Physics Service (`backend-digital-twin/rust-physics-engine`, `backend-gateway/src/rustTwinBridge.js`)**:
  - Added [modal_physics.rs](backend-digital-twin/rust-physics-engine/src/modal_physics.rs) implementing Hann-windowed Welch PSD estimation via `rustfft` (`6.4.1`) with parabolic sub-bin peak interpolation, spectral concentration, normalized Shannon spectral entropy, 3 dB bandwidth, closed-form $N$-DOF uniform shear-building & Euler-Bernoulli modal solvers, and constant-mass stiffness-loss estimation ($\Delta k / k_0 = 1 - (\hat{f}_1 / f_{1,0})^2$).
  - Added standalone Rust binary [twin_service.rs](backend-digital-twin/rust-physics-engine/src/bin/twin_service.rs) (`--oneshot`, `--stdio`, and `--listen` HTTP mode) and wired it into [rustTwinBridge.js](backend-gateway/src/rustTwinBridge.js) so the Node gateway invokes the compiled Rust engine (`rustfft-6.1` / `rust-modal-solver`) when `waveformSample` or modal checks arrive.
- **Structure Geofence Polygon Registry & Crowd Operational Modal Identification ([digitalTwin.js](backend-gateway/src/digitalTwin.js))**:
  - Replaced the circular lookup table and `Math.random()` fallback with `STRUCTURE_REGISTRY` (WGS-84 ray-casting `pointInPolygon` geofences for bridges, towers, tunnels, and buildings) plus explicitly documented linear-elastic modal assumptions.
  - Unknown coordinates outside registered geofence polygons return `status: "no_twin"`, `structureId: null`, and `twinCorrelation: null` — never falling back to `downtown_bridge_01` even if `structureId` is client-asserted.
  - Added `estimateCrowdModalState` to aggregate distinct attested devices (`ecPublicKeySha256`) inside a structure polygon over a sliding window, track dominant frequency shifts from enrolled baseline $f_{1,0}$, and classify stiffness loss (`minor_softening`, `moderate_stiffness_loss`, `significant_stiffness_loss`).
- **Cyber-Physical Tamper Hypothesis Test ([digitalTwin.js](backend-gateway/src/digitalTwin.js), [server.js](backend-gateway/src/server.js), [db.js](backend-gateway/src/db.js), [commandState.js](backend-gateway/src/commandState.js), [page.tsx](my-app/app/page.tsx))**:
  - Replaced naive `twinCorrelation < 0.40` tampering threshold with `evaluateTamperHypothesis` ($H_0$ natural seismic/modal vs. $H_1$ out-of-band $>10.5\text{ Hz}$ injection, high-purity off-mode monotonic carrier, or cross-device spectral contradiction).
  - Natural low-frequency earthquakes (e.g. `0.8 Hz` earthquake waveform on a `2.4 Hz` bridge) are classified as `natural_seismic_off_resonance` with `tamperDetected: false`, whereas `12.8 Hz` harmonic injections and conflicting peer signals trigger `tamperDetected: true`.
  - Persisted `twin_assessment_json` in SQLite (`db.js`), exposed `twinAssessment` in `/api/ingest` and `/api/command-state` (removing `0.5`/`0.82` default stubs in `commandState.js`), and updated `my-app/app/page.tsx` to read server-verified `twinAssessment.tamperDetected`.

### Real vs. Simulated After Phase 5
- **Now Real**: Compiled Rust `rustfft` PSD + modal physics binary (`twin_service`); ray-casting polygon geofence registry with explicit `no_twin` handling; crowd-sourced OMA frequency & stiffness-loss estimation across attested devices; statistical cyber-physical tamper hypothesis testing distinguishing `0.8 Hz` natural quakes from `12.8 Hz` injection and peer conflict; zero `Math.random()`.
- **Still Pending Later Phases**: Blockchain contract fixes & Merkle batch anchoring (Phase 6); incentive accounting (Phase 7); broader dashboard/LLM simulation labeling & prompt hardening (Phase 8); full benchmark evaluation suite (Phase 9).

### Verification
- `backend-digital-twin/rust-physics-engine`: `cargo test` — **3/3** passed (`detects_pure_sine_within_point_zero_five_hz`, `detects_point_eight_hz_seismic_wave_accurately`, `shear_building_modes_and_stiffness_loss`); `cargo build --release --bin twin_service` exited 0.
- `backend-gateway`: `npm test` — **16/16** passed (`phase1_trust`: 5, `phase2_consensus`: 3, `phase4_federated`: 3, `phase5_twin`: 5).
- `my-app`: `npx tsc --noEmit` exited 0.

## Phase 4 — Real Data, Int8 TFLite Models, and Robust Federated Learning

### Changed
- **Reproducible Real-Data Pipeline (`ml-training/data_pipeline.py`, `ml-training/signal_features.py`, `ml-training/DATASET_MANIFEST.json`)**:
  - Verified open licenses and built a checksummed download + feature pipeline producing **3,206 windows** (`719` positive strong-motion seismic windows across **28 unique stations** from EarthScope FDSN M6.4–M7.1 events; `2,487` negative windows across **9 hard-negative domains**: UCI HAR walking/stairs/idle across 30 subjects [CC BY 4.0], Livorno urban driving [CC BY 4.0], PabRod elevator [Apache-2.0], UCI 00611 rotating machinery [CC BY 4.0], Torroja Bridge SHM ambient vibration [CC BY 4.0], and EarthScope quiet station baselines).
  - Added optional loader for user-collected phone shake-table CSVs (`ml-training/data/phone_recordings/*.csv`).
  - Mirrored Android `SignalProcessor.kt` + `VibrationFeatureExtractor.kt` preprocessing (`resample_uniform` @ 50 Hz, 3-axis DC removal + zero-phase 2nd-order Butterworth `[0.4..20 Hz]` bandpass, 3×3 PCA1 projection, Welch PSD, and `signed_log1p` feature compression).
- **Int8 TFLite Training, Manifest Pinning & Baselines (`ml-training/train_pipeline.py`, `ml-training/eval_report.json`)**:
  - Trained `tiny_int8` (`12` features, `5.48 KB`) and `small_int8` (`32` features + `256`-sample PCA1 window, `12.84 KB`) using strict `StratifiedGroupKFold(n_splits=5)` subject/site/station splits (zero group leakage).
  - Committed real int8 `.tflite` models and matching [model_manifest.json](android/sensing-core/src/main/assets/models/model_manifest.json) with SHA-256 hashes; deleted the two duplicate mock `anomaly_model.tflite` files and legacy training stubs.
  - Added `verifyModelManifest` Gradle task in [android/sensing-core/build.gradle.kts](android/sensing-core/build.gradle.kts) (`preBuild.dependsOn`) that fails the build if any manifest model is missing or SHA-256 mismatches.
  - Wired `signed_log1p` parity into [TfliteVibrationAnomalyDetector.kt](android/sensing-core/src/main/java/com/sih26223/sensing/ml/TfliteVibrationAnomalyDetector.kt), [VibrationAnomalyPipeline.kt](android/sensing-core/src/main/java/com/sih26223/sensing/ml/VibrationAnomalyPipeline.kt), [AnomalyModelSelector.kt](android/sensing-core/src/main/java/com/sih26223/sensing/ml/AnomalyModelSelector.kt), and [MobileSensingLayer.kt](android/sensing-core/src/main/java/com/sih26223/sensing/MobileSensingLayer.kt).
- **Real Federated Learning & Poisoning Resistance (`backend-gateway/src/federatedAggregator.js`, `ml-training/federated_eval.py`, `FederatedLearningWorker.kt`)**:
  - Replaced the counter stub in [federatedAggregator.js](backend-gateway/src/federatedAggregator.js) with `FederatedCoordinator` supporting `FedAvg`, coordinate-wise `Trimmed Mean`, and `Krum`, L2 norm clipping, per-round client uniqueness, and versioned weight artifacts with SHA-256.
  - Upgraded [FederatedLearningWorker.kt](android/app/src/main/java/com/sih26223/app/FederatedLearningWorker.kt) to compute signed local SGD deltas over `SecureObservationStore` observations instead of hardcoded stubs.

### Real vs. Simulated After Phase 4
- **Now Real**: Public seismic + SHM + walking/stairs/driving/elevator/machinery datasets with SHA-256 manifest; leak-free `StratifiedGroupKFold` evaluation; exported `tiny_int8` (`5.48 KB`) & `small_int8` (`12.84 KB`) TFLite models verified at Gradle build time; real server-side FedAvg / Trimmed Mean / Krum aggregation; real Android local SGD worker.
- **Still Simulated / Pending Later Phases**: Battery drain (`est_inference_mah_per_day`) is an analytical estimate from measured host TFLite latency until Phase 9 device profiling; user shake-table phone recordings directory is ready for physical phone CSVs; digital twin physics (Phase 5); blockchain anchoring & contracts (Phase 6); incentives (Phase 7); dashboard/LLM (Phase 8).

### Verification & Metrics
- **Leak-free Test Split (`649` windows, `140` seismic pos / `509` neg)**:
  - `tiny_int8` (`5.48 KB`, `0.0316 ms` host TFLite, `0.0077 mAh/day` est): `ROC-AUC = 0.9650`, `PR-AUC = 0.9261`, `F1 = 0.8017`, `Precision = 0.9510`, `Recall = 0.6929`, `FPR = 0.00982` (`0.0` on walking/stairs/machinery/seismic_quiet), `mean detection latency = 2.857 s` (`p90 = 5.1 s`).
  - `small_int8` (`12.84 KB`, `0.0919 ms` host TFLite, `0.0224 mAh/day` est): `ROC-AUC = 0.8998`, `PR-AUC = 0.7034`, `Precision = 1.0000`, `Recall = 0.2000` @ `0.50`, `FPR = 0.0` (`0.0` false alarms/device-day across all 7 test negative domains).
  - **Baselines**: `MyShake (2016 features)` `ROC-AUC = 0.8888`, `PR-AUC = 0.6873`; `STA/LTA` `ROC-AUC = 0.5833`, `PR-AUC = 0.2398`, `2652.26 FA/day`; `Classical Peak` `ROC-AUC = 0.2807`, `PR-AUC = 0.1495`.
- **Federated Poisoning (`ml-training/federated_eval.py`, 10 clients, label-flip × 8 scaling)**:
  - `FedAvg`: `0.8882` (0% poison) -> `0.4952` (10%) -> `0.0950` (40%).
  - `Trimmed Mean (trim=0.25)`: holds `0.8872` up to 20% poison (`0.1025` at 30%).
  - `Krum`: holds **`0.8858`** across **0% to 40%** Byzantine poisoning.
- **Test Suites**:
  - `ml-training/test_pipeline.py`: **3/3** passed.
  - `backend-gateway`: `npm test` — **11/11** passed (`phase1_trust`: 5, `phase2_consensus`: 3, `phase4_federated`: 3).
  - `android`: `.\gradlew.bat :sensing-core:testDebugUnitTest :app:compileDebugKotlin --no-daemon` — `verifyModelManifest` passed (**2** models verified), **17/17** unit tests passed, `:app` compiled cleanly.

## Phase 3 — Signal Processing and Detection

### Changed
- **Timestamp-Resampled, Orientation-Invariant Signal Processing (`android/sensing-core`)**:
  - Added [SignalProcessor.kt](android/sensing-core/src/main/java/com/sih26223/sensing/sensing/SignalProcessor.kt):
    - `resampleUniform`: interpolates irregular `SensorEvent.timestamp` streams (in ns) onto a uniform sample rate grid, computing actual `observedRateHz` instead of assuming a nominal 50 Hz / 3.0 s window.
    - `extractOrientationInvariantSignals`: subtracts per-axis DC gravity, runs zero-phase 2nd-order Butterworth bandpass (`0.4–20 Hz`), computes `dynamicMagnitude`, and projects 3D dynamic acceleration onto its 1st principal component (`dominantPcaAxis` via 3×3 Jacobi eigendecomposition), eliminating the `2f` frequency doubling of rectified `|a|-g` (a true 2.4 Hz horizontal sway now reads 2.4 Hz, not 4.83 Hz).
    - `welchPsd` & `fftRadix2`: Cooley-Tukey radix-2 FFT + Hann-windowed Welch PSD with parabolic peak interpolation.
  - Added [StaLtaDetector.kt](android/sensing-core/src/main/java/com/sih26223/sensing/sensing/StaLtaDetector.kt): replaces Android's one-shot `TYPE_SIGNIFICANT_MOTION` trigger (which never re-armed or reset `isAwake` and is unreliable for stationary structure-mounted phones). Freezes LTA during active triggers and automatically resets `isAwake=false` after quiet holdover.
  - Upgraded [OrientationIndependentFeatureExtractor.kt](android/sensing-core/src/main/java/com/sih26223/sensing/sensing/OrientationIndependentFeatureExtractor.kt), [SensorAcquisitionManager.kt](android/sensing-core/src/main/java/com/sih26223/sensing/sensing/SensorAcquisitionManager.kt), [VibrationPreprocessor.kt](android/sensing-core/src/main/java/com/sih26223/sensing/ml/VibrationPreprocessor.kt), [SensingModels.kt](android/sensing-core/src/main/java/com/sih26223/sensing/model/SensingModels.kt), and [MobileSensingLayer.kt](android/sensing-core/src/main/java/com/sih26223/sensing/MobileSensingLayer.kt).
- **Wired `MobileSensingLayer` & Removed Mock/Legacy Paths (`android/app`, `android/sensing-core`)**:
  - Wired `MobileSensingLayer` directly into [MainActivity.kt](android/app/src/main/java/com/sih26223/app/MainActivity.kt) and updated [activity_main.xml](android/app/src/main/res/layout/activity_main.xml). Deleted legacy `SensorEventListener`, mean-crossing frequency estimator, `Math.sin` simulated FFT, audio micro-crack / fake Gemini SOS paths, fake token uptime counter, and raw `deviceId` + exact coordinates from BLE SOS advertising (now uses [GeoHash.kt](android/sensing-core/src/main/java/com/sih26223/sensing/util/GeoHash.kt) precision-6 cell + short alias tag).
  - Deleted legacy/mock classes: `AnomalyDetector.kt`, `AcousticFingerprint.kt`, `ZKProofGenerator.kt`, and `UltrasonicTransceiver.kt`. Cleaned [GatewaySyncManager.kt](android/sensing-core/src/main/java/com/sih26223/sensing/network/GatewaySyncManager.kt), [WearableMessageListenerService.kt](android/app/src/main/java/com/sih26223/app/WearableMessageListenerService.kt), and [BleMeshRouter.kt](android/sensing-core/src/main/java/com/sih26223/sensing/comms/BleMeshRouter.kt).

### Real vs. Simulated After Phase 3
- **Now Real**: `MobileSensingLayer` wired end-to-end in `MainActivity`; `SensorEvent.timestamp` uniform resampling; 3-axis gravity removal + bandpass + 3×3 PCA projection; radix-2 Welch PSD peak frequency & band energies; STA/LTA wake/sleep gate verified on stationary-phone synthetic shaking (fires < 0.5 s, resets `isAwake=false` on quiet, re-arms); coarsened BLE SOS geohash.
- **Still Simulated / Pending Later Phases**: On-device detection uses calibrated STA/LTA + orientation-invariant heuristics until Phase 4 trains & exports the real int8 TFLite models (current `anomaly_model.tflite` & `FederatedLearningWorker` are Phase 4); digital twin (Phase 5); blockchain (Phase 6); incentives (Phase 7); dashboard/LLM (Phase 8). Note: physical handset shake-table testing of `StaLtaDetector` is part of Phase 4 real-data collection.

### Verification
- `android`: `.\gradlew.bat :sensing-core:testDebugUnitTest :app:compileDebugKotlin --no-daemon` — **17/17** unit tests passed (`SignalProcessingAndStaLtaTest`: 5, `TrustLayerTest`: 3, `VibrationFeatureExtractorTest`: 4, `DeviceTierClassifierTest`: 4, `SensorQualityScorerTest`: 1) and `:app` compiled cleanly.
  - Verified synthetic 2.4 Hz horizontal sway with 9.81 m/s² Z-gravity and ±15% jitter at 44 Hz nominal rate recovers 2.4 Hz within `< 0.1 Hz` (not 4.83 Hz).
  - Verified 0.85 Hz, 1.75 Hz, 6.25 Hz, 11.4 Hz across arbitrary 3D orientations and ±15% sample-rate jitter all within `< 0.1 Hz`.
  - Verified `StaLtaDetector` stays asleep during 12 s quiet baseline, wakes within 0.5 s on stationary-phone shaking, resets `isAwake=false` after quiet return, and re-arms on subsequent shaking.

## Phase 2 — Real Multi-Device Consensus

### Changed
- **Spatial-Temporal Geohash & SQLite Window Queries**:
  - Extended [backend-gateway/src/geohash.js](backend-gateway/src/geohash.js) with `decodeGeohashBounds`, `geohashNeighbors` (9-cell neighborhood), and `haversineMeters`.
  - Extended [backend-gateway/src/db.js](backend-gateway/src/db.js) with `spatial_geohash`, `cell_geohash`, `location_context_json`, `consensus_json`, idempotent schema migrations, `queryVerifiedEventsInWindow` (joining `events` with active `devices`), and `getLatestDeviceEvent`.
- **Sybil-Resistant, Seismology-Aware Consensus Engine**:
  - Added [backend-gateway/src/consensusEngine.js](backend-gateway/src/consensusEngine.js):
    - Filters verified events within radius `R` (default 5 km) and sliding window `W` (default 30 s) using geohash neighbor pre-filtering + exact Haversine distance.
    - Enforces attested hardware uniqueness by `ec_public_key_sha256` (deduplicating re-enrolled pseudonyms sharing one Keystore key).
    - Caps per-device influence (`maxDeviceWeight = 1.0`) and per-micro-cell influence (`maxCellWeight = 1.8` per precision-7 ~150 m cell).
    - Implements optional Proof-of-Location (`evaluateLocationProof`) cross-checking hashed `wifiBssids`/`cellIds`/`blePeers` across nearby peers and checking impossible travel velocity (`> 340 m/s`) against the key's prior event.
    - Implements seismology P-wave arrival-time consistency (`checkPWaveConsistency`): checks pairwise moveout bounds (`|dt| <= d / v_min + tol`) and fits a physical 2D plane-wave slowness vector (`|s| <= 1 / v_min`).
    - Outputs Byzantine-robust weighted median anomaly score, calibrated `confidence`, epistemic + aleatoric `uncertainty`, `confidenceInterval95`, and coarsened peer correlation links.
- **Gateway & Android Integration**:
  - Wired `computeConsensus` into [backend-gateway/src/server.js](backend-gateway/src/server.js), [backend-gateway/src/scoringEngine.js](backend-gateway/src/scoringEngine.js), and [backend-gateway/src/commandState.js](backend-gateway/src/commandState.js); added optional `locationContext` to `IngestPayloadSchema` and updated [GatewaySyncManager.kt](android/sensing-core/src/main/java/com/sih26223/sensing/network/GatewaySyncManager.kt) to optionally attach on-device SHA-256-hashed neighbor context.
  - Removed all remaining `mockNearbyDetections` references from `seed_events.js` and `test.js`.
- **Explicit Attacker Threat Model**:
  - Added [backend-gateway/src/consensusThreatModel.js](backend-gateway/src/consensusThreatModel.js) modeling `maliciousFraction`, `coordinated_burst_same_cell`, `gps_spoofing`, `unphysical_wave_burst`, `replay_storm`, and `honest_earthquake`.

### Real vs. Simulated After Phase 2
- **Now Real**: Server-side spatial-temporal consensus over SQLite-persisted verified events; attested hardware uniqueness; per-device & per-cell Sybil caps; optional Proof-of-Location RF contradiction & impossible-travel checks; 2D plane-wave P-wave arrival ordering check; calibrated confidence & uncertainty intervals; Byzantine-robust weighted median aggregation.
- **Still Simulated / Pending Later Phases**: Explicit threat-model sweep evaluation harness (`consensusThreatModel.js`, labelled simulation for adversary benchmarking); legacy `MainActivity` signal processing & audio path (Phase 3); ML training & FL (Phase 4); digital twin modal physics (Phase 5); blockchain anchoring & parametric insurance (Phase 6); incentives (Phase 7); dashboard simulation badges & LLM advisory hardening (Phase 8).

### Verification
- `backend-gateway`: `npm test` — **8/8** tests passed (`phase1_trust.test.js`: 5, `phase2_consensus.test.js`: 3).
- `consensusThreatModel.runAttackSweep()` (`totalDevices=16`, `f=[0.1, 0.25, 0.4]`, `triggerThreshold=0.65`):
  - `falseTriggerRate = 0` across all 4 attack modes (`maxConfidence`: same-cell burst `0.0831`, GPS spoofing `0.0810`, unphysical wave burst `0.0292`, replay storm `0.0812`).
  - `honest_earthquake`: `trueDetectionRate = 1` at `f = 0.1, 0.25, 0.4` (`minConfidence`: `0.9193`, `0.9005`, `0.8817`).
- `android`: `.\gradlew.bat :sensing-core:testDebugUnitTest :app:compileDebugKotlin --no-daemon` — **12/12** unit tests passed and `:app` compiled cleanly.

## Phase 1 — Trust Layer (Attested, Sybil-Resistant Ingestion)

### Changed
- **Repo & Config Hygiene**:
  - Updated [.gitignore](.gitignore) to exclude `.env*`, SQLite `*.db`/`*.sqlite*`, `android/kapt_*.log`/`*.txt`, `android/.idea_backup/`, and `target/`/`rust/target/`.
  - Untracked `android/local.properties`, `android/kapt_*`, and `android/.idea_backup/` from git without deleting local files.
  - Removed hardcoded LAN IPs from `GatewaySyncManager.kt` (now uses `BuildConfig.GATEWAY_BASE_URL`) and `my-app/next.config.ts` (now uses `ALLOWED_DEV_ORIGINS`).
  - Added [backend-gateway/.env.example](backend-gateway/.env.example) and [my-app/.env.example](my-app/.env.example).
- **Android Trust Core (`android/sensing-core`, `android/app`)**:
  - Upgraded `DeviceIdProvider.kt` to generate a salted, rotating epoch pseudonym (`EpochPseudonymGenerator`, HMAC-SHA256 over persistent `EncryptedSharedPreferences` install secret + salt + epoch index) and replaced the per-launch `UUID.randomUUID()` in `MainActivity.kt`.
  - Added `CanonicalJson.kt` implementing RFC 8785 (JCS) deterministic UTF-8 canonicalization.
  - Upgraded `CryptoSigner.kt` to generate epoch-scoped ECDSA P-256 keys in `AndroidKeyStore` with `setAttestationChallenge(serverNonce)` and StrongBox preference (TEE fallback), plus persistent BouncyCastle `1.80` FIPS 204 `ML-DSA-65` keys bound at enrollment. Removed all mock/fallback signature strings.
  - Upgraded `GatewaySyncManager.kt` to perform two-step challenge + hardware attestation enrollment (`/api/devices/challenge`, `/api/devices/enroll`) and sign RFC 8785 canonical event payloads with both ECDSA and ML-DSA-65, removing all client-asserted trust fields (`sensorTier`, `hasHardwareAttestation`, `localDeviceCount`, `biometricAuth`, `mockZkProof`).
- **Verification Gateway (`backend-gateway`)**:
  - Added [backend-gateway/src/androidAttestation.js](backend-gateway/src/androidAttestation.js): X.509 certificate chain validator pinned to official Google Hardware Attestation Root CAs, ASN.1 DER parser for OID `1.3.6.1.4.1.11129.2.1.17`, verifying single-use server challenge, TEE/StrongBox security level (rejecting software attestation), locked bootloader, and `VERIFIED` boot state. Derives `hardwareTier` (`T1`/`T2`) and `deviceTrust` (`1.0`/`0.85`) strictly server-side.
  - Added [backend-gateway/src/canonicalJson.js](backend-gateway/src/canonicalJson.js) (RFC 8785 JCS) and [backend-gateway/src/geohash.js](backend-gateway/src/geohash.js) (precision-6 geohash coarsening).
  - Replaced the in-memory array with bounded SQLite persistence ([backend-gateway/src/db.js](backend-gateway/src/db.js) via `node:sqlite`) for challenges, enrolled devices, replay nonces, and events.
  - Hardened [backend-gateway/src/server.js](backend-gateway/src/server.js) and [backend-gateway/src/scoringEngine.js](backend-gateway/src/scoringEngine.js): strict Zod schemas, `32kb` body limit (`413`), timestamp skew window (`403`), SQLite replay cache (`409`), per-device sliding-window rate limit (`429`), real ECDSA + enrolled ML-DSA-65 verification with zero soft-accept, bearer/API-key auth on read endpoints and Socket.IO, origin-locked CORS, removal of `deviceId` and exact coordinates from public feeds, and `SIMULATION=true` gating on simulated dispatch/evacuation routes.
- **Dashboard Compatibility (`my-app`)**:
  - Updated `my-app/lib/command/{gateway,types,normalize,useCommandFeed}.ts`, `my-app/components/godseye/sceneSync.ts`, and `my-app/app/page.tsx` to authenticate gateway requests via `NEXT_PUBLIC_GATEWAY_TOKEN` and consume anonymized `sensorRef` + geohash-coarsened coordinates.

### Real vs. Simulated After Phase 1
- **Now Real**: Android Keystore ECDSA P-256 attestation generation & server-side X.509/ASN.1 verification against pinned Google roots; FIPS 204 ML-DSA-65 signing & strict verification against enrolled keys; RFC 8785 canonical signing; rotating salted epoch pseudonyms; SQLite persistence; replay/rate-limit/schema/body-limit/timestamp enforcement; read API auth; geohash location coarsening; strict CORS.
- **Still Simulated / Pending Later Phases**: Multi-device spatial-temporal consensus (`nearbyConfirmedCount=1` placeholder until Phase 2); legacy `MainActivity` signal processing & audio path (Phase 3); ML model training & federated learning (Phase 4); digital twin modal physics (Phase 5); blockchain anchoring & parametric insurance contracts (Phase 6); incentive tokenomics (Phase 7); dashboard simulation badges & LLM advisory hardening (Phase 8).

### Verification
- `backend-gateway`: `npm test` (`node --test test/*.test.js`) — **5/5** tests passed (`phase1_trust.test.js`).
- `android`: `.\gradlew.bat :sensing-core:testDebugUnitTest :app:compileDebugKotlin --no-daemon` — **12/12** unit tests passed (`TrustLayerTest`: 3, `VibrationFeatureExtractorTest`: 4, `DeviceTierClassifierTest`: 4, `SensorQualityScorerTest`: 1) and `:app` Kotlin compilation succeeded.
- `my-app`: `npx tsc --noEmit` — passed with 0 errors.
