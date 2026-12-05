# Reproducible Evaluation Suite (`/eval`)

This directory regenerates every experimental result, Markdown/LaTeX paper table, and SVG vector figure with fixed random seeds (`SEED = 42`).

## Experiments

| ID | Experiment | Driver | Source Data / Method | Output |
|---|---|---|---|---|
| **(a)** | Detection Accuracy vs. Baselines | `eval/run_all.py` | Real `ml-training/data/processed_dataset.npz` (`StratifiedGroupKFold`, `n_splits=5`), committed int8 `.tflite` models vs. MyShake / STA-LTA / Classical Peak | `eval/results/exp_a_ml_baselines.json`, `fig1_ml_roc_pr_baselines.svg` |
| **(b)** | Consensus & Sybil Attack Sweep | `eval/run_node_experiments.js` | `consensusThreatModel.js` across `f ∈ [0.0, 0.1, 0.25, 0.4, 0.5]` for Sybil bursts, GPS spoofing, and unphysical P-wave injections | `eval/results/exp_b_consensus_sybil.json`, `fig2_sybil_consensus_sweep.svg` |
| **(c)** | Digital Twin Natural vs. Tamper Discrimination | `eval/run_node_experiments.js` | 100 scenarios (`0.8 Hz` broadband quakes, `2.4 Hz` modal, `1.9 Hz` softening vs. `12.8 Hz` OOB / `6.5 Hz` pure tone / peer conflict) via compiled Rust `twin_service` | `eval/results/exp_c_twin_discrimination.json`, `fig3_twin_tamper_discrimination.svg` |
| **(d)** | Federated Poisoning Sweep | `eval/run_all.py` | `ml-training/federated_eval.py` across 10 real-data clients under 0%–40% label-flip ×8 Byzantine poisoning | `eval/results/exp_d_federated_poisoning.json`, `fig4_federated_poisoning.svg` |
| **(e)** | Incentive Anti-Gaming Analysis | `eval/run_node_experiments.js` | Analytical game-theoretic simulation (`simulation: true`) over solo spoofing, high-freq spam, and `k = 2..20` collusion rings | `eval/results/exp_e_incentive_gaming.json` |
| **(f)** | EVM Gas & Groth16 Proving Benchmarks | `blockchain/scripts/benchmark_eval.mjs` | Local Hardhat EVM execution of `MerkleEventAnchor` (`N=1..128`), `ParametricInsurance` (2-of-3), and `Groth16Verifier` (`anomaly.circom`) | `eval/results/exp_f_blockchain_gas.json`, `fig5_blockchain_gas_amortization.svg` |

## Commands

```bash
# Run all test suites across ML, Rust, Backend Gateway, Hardhat, Frontend, and Android
make test

# Regenerate all paper results, tables, and figures from scratch
make eval

# Containerized gateway + reproducibility build
READ_API_TOKEN=change-me-dev-read-token docker compose up --build
```
