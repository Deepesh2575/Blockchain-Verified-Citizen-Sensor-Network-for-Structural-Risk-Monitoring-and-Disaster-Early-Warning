PYTHON ?= python3
VENV_PY := $(if $(wildcard ml-training/venv_win/Scripts/python.exe),ml-training/venv_win/Scripts/python.exe,$(if $(wildcard ml-training/venv/bin/python),ml-training/venv/bin/python,$(PYTHON)))

.PHONY: help test eval test-rust test-ml test-gateway test-blockchain test-frontend test-android clean

help:
	@echo "Targets:"
	@echo "  make test       - Run all unit and integration suites (ML, Rust, Gateway, Blockchain, Frontend, Android)"
	@echo "  make eval       - Regenerate all paper results, Markdown/LaTeX tables, and SVG figures under eval/"
	@echo "  make clean      - Remove generated eval results/figures/tables"

test-ml:
	$(VENV_PY) ml-training/test_pipeline.py

test-rust:
	cd backend-digital-twin/rust-physics-engine && cargo test

test-gateway:
	cd backend-gateway && npm test

test-blockchain:
	cd blockchain && npm test

test-frontend:
	cd my-app && npx tsc --noEmit

test-android:
	cd android && ./gradlew :sensing-core:testDebugUnitTest :app:compileDebugKotlin --no-daemon

test: test-ml test-rust test-gateway test-blockchain test-frontend

eval:
	$(VENV_PY) eval/run_all.py

clean:
	rm -rf eval/results/*.json eval/tables/*.md eval/tables/*.tex eval/figures/*.svg
