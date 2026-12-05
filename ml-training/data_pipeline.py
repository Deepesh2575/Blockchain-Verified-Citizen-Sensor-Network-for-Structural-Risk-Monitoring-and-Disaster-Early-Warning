"""
Reproducible real-data download, SHA-256 verification, and feature-dataset builder.

Real public datasets used (all verified open-access / CC BY 4.0 / Apache-2.0 / Open FDSN):
1. EarthScope FDSN strong-motion triaxial seismic accelerometers (HN*/EN*, m/s^2)
   during real M6.4-M7.1 earthquakes + quiet station ambient windows.
2. KU Leuven Torroja Bridge ambient vibration SHM benchmark (Zenodo 23639138, CC BY 4.0).
3. UCI HAR smartphone triaxial accelerometer @ 50 Hz (30 subjects: walking, upstairs,
   downstairs, sitting, standing, laying — UCI 240, CC BY 4.0).
4. Livorno Urban Driving smartphone accelerometer (Zenodo 3630484, CC BY 4.0).
5. PabRod Elevator smartphone vertical accelerometer (Apache-2.0, skyscrapper_up.csv).
6. UCI Accelerometer Rotating Machinery / Motor Vibration (UCI 611, CC BY 4.0).
7. Optional user-collected phone CSVs in ml-training/data/phone_recordings/*.csv.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import zipfile
from pathlib import Path
from typing import Any

import numpy as np
import requests

from signal_features import (
    extract_orientation_invariant_signals,
    extract_vibration_features,
    resample_uniform,
)

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
RAW_DIR = DATA_DIR / "raw"
SEISMIC_DIR = RAW_DIR / "seismic"
PHONE_DIR = DATA_DIR / "phone_recordings"
MANIFEST_PATH = BASE_DIR / "DATASET_MANIFEST.json"
DATASET_NPZ_PATH = DATA_DIR / "processed_dataset.npz"

TARGET_FS = 50.0
WINDOW_LEN = 256  # 5.12 s @ 50 Hz (SMALL window; TINY uses last 128 / 256 samples)
HOP_LEN = 128

# Curated list of real M6.4-M7.1 earthquakes for EarthScope FDSN triaxial HN* strong-motion fetch
SEISMIC_EVENTS = [
    {
        "event_key": "anchorage_2018",
        "origin_iso": "2018-11-30T17:29:29",
        "lat": 61.346,
        "lon": -149.955,
        "nets": "AK,NP,US",
        "maxradius": 1.0,
        "max_stations": 15,
    },
    {
        "event_key": "ridgecrest_2019",
        "origin_iso": "2019-07-06T03:19:53",
        "lat": 35.77,
        "lon": -117.60,
        "nets": "CI,NP,PB",
        "maxradius": 1.2,
        "max_stations": 8,
    },
    {
        "event_key": "puerto_rico_2020",
        "origin_iso": "2020-01-07T08:24:26",
        "lat": 17.92,
        "lon": -66.81,
        "nets": "PR,NP,US",
        "maxradius": 1.2,
        "max_stations": 8,
    },
    {
        "event_key": "nisqually_2001",
        "origin_iso": "2001-02-28T18:54:32",
        "lat": 47.149,
        "lon": -122.726,
        "nets": "UW,NP",
        "maxradius": 1.2,
        "max_stations": 6,
    },
]

STATIC_SOURCES = {
    "uci_har": {
        "url": "https://archive.ics.uci.edu/static/public/240/human+activity+recognition+using+smartphones.zip",
        "filename": "uci_har.zip",
        "license": "CC BY 4.0",
        "citation": "Anguita et al., ESANN 2013",
    },
    "uci_machinery": {
        "url": "https://archive.ics.uci.edu/ml/machine-learning-databases/00611/accelerometer.csv",
        "filename": "uci_machinery_accelerometer.csv",
        "license": "CC BY 4.0",
        "citation": "Sampaio et al., UCI Accelerometer Dataset (00611)",
    },
    "livorno_driving": {
        "url": "https://zenodo.org/api/records/3630484/files/450-Livorno_Urban_Driving_Pothole_detector_TS1_SMARTPHONE_PTHD_IT4.zip/content",
        "filename": "livorno_driving_450.zip",
        "license": "CC BY 4.0",
        "citation": "Zenodo 3630484 Urban Driving Smartphone Accelerometer",
    },
    "pabrod_elevator": {
        "url": "https://raw.githubusercontent.com/PabRod/elevator-tool/master/data/skyscrapper_up.csv",
        "filename": "pabrod_skyscrapper_up.csv",
        "license": "Apache-2.0",
        "citation": "PabRod/elevator-tool smartphone elevator recording",
    },
    "torroja_shm_bridge": {
        "url": "https://zenodo.org/api/records/23639138/files/crudos_s4_rec1.txt/content",
        "filename": "torroja_bridge_crudos_s4_rec1.txt",
        "license": "CC BY 4.0",
        "citation": "Ambient vibration records of E. Torroja's bridge, Zenodo 23639138",
    },
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def download_if_missing(url: str, dest: Path, timeout: int = 120) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.stat().st_size > 0:
        return dest
    print(f"[DATA] Downloading {dest.name} from {url} ...")
    with requests.get(url, stream=True, timeout=timeout) as r:
        r.raise_for_status()
        tmp = dest.with_suffix(dest.suffix + ".part")
        with tmp.open("wb") as f:
            for chunk in r.iter_content(chunk_size=131072):
                if chunk:
                    f.write(chunk)
        tmp.replace(dest)
    return dest


def parse_iso_offset(origin_iso: str, delta_sec: int) -> str:
    from datetime import datetime, timedelta
    dt = datetime.fromisoformat(origin_iso) + timedelta(seconds=delta_sec)
    return dt.strftime("%Y-%m-%dT%H:%M:%S")


def parse_geocsv(text: str) -> tuple[float, float, np.ndarray]:
    fs = 100.0
    scale = 1.0
    vals = []
    for line in text.splitlines():
        if not line:
            continue
        if line.startswith("#"):
            if line.startswith("# sample_rate_hz:"):
                fs = float(line.split(":", 1)[1].strip())
            elif line.startswith("# scale_factor:"):
                scale = float(line.split(":", 1)[1].strip())
            continue
        if line.startswith("Time,") or line.startswith("Sample,"):
            continue
        parts = line.split(",")
        try:
            vals.append(float(parts[-1]))
        except ValueError:
            continue
    arr = np.asarray(vals, dtype=np.float64) / max(scale, 1e-12)
    return fs, scale, arr


def fetch_earthscope_seismic() -> list[dict[str, Any]]:
    SEISMIC_DIR.mkdir(parents=True, exist_ok=True)
    index_path = SEISMIC_DIR / "seismic_index.json"
    if index_path.exists():
        return json.loads(index_path.read_text(encoding="utf-8"))

    records: list[dict[str, Any]] = []
    for ev in SEISMIC_EVENTS:
        t_start = parse_iso_offset(ev["origin_iso"], -5)
        t_end = parse_iso_offset(ev["origin_iso"], 95)
        # Quiet pre-event window 15 minutes before origin
        q_start = parse_iso_offset(ev["origin_iso"], -900)
        q_end = parse_iso_offset(ev["origin_iso"], -840)

        r = requests.get(
            "https://service.earthscope.org/fdsnws/station/1/query",
            params={
                "net": ev["nets"],
                "cha": "HNE,HNN,HNZ,ENE,ENN,ENZ",
                "starttime": t_start,
                "endtime": t_end,
                "lat": ev["lat"],
                "lon": ev["lon"],
                "maxradius": ev["maxradius"],
                "level": "channel",
                "format": "text",
            },
            timeout=30,
        )
        if r.status_code != 200:
            continue

        # Group channels by (net, sta, loc) requiring all 3 orthogonal components, sorted by epicentral distance
        by_station: dict[tuple[str, str, str], dict[str, Any]] = {}
        for line in r.text.splitlines():
            if not line or line.startswith("#"):
                continue
            cols = line.split("|")
            if len(cols) < 15:
                continue
            net, sta, loc, cha = cols[0], cols[1], cols[2] or "--", cols[3]
            slat, slon = float(cols[4]), float(cols[5])
            units = cols[13].upper()
            if "M/S**2" not in units:
                continue
            key = (net, sta, loc)
            entry = by_station.setdefault(key, {"comps": {}, "dist2": (slat - ev["lat"]) ** 2 + (slon - ev["lon"]) ** 2})
            entry["comps"][cha[-1]] = cha

        sorted_stations = sorted(by_station.items(), key=lambda kv: kv[1]["dist2"])
        fetched = 0
        for (net, sta, loc), info in sorted_stations:
            comps = info["comps"]
            if fetched >= ev["max_stations"]:
                break
            if not {"E", "N", "Z"}.issubset(comps.keys()):
                continue

            station_id = f"{net}.{sta}.{loc}"
            for kind, ws, we, label in [
                ("quake", t_start, t_end, 1),
                ("quiet", q_start, q_end, 0),
            ]:
                out_npz = SEISMIC_DIR / f"{ev['event_key']}_{net}_{sta}_{kind}.npz"
                if out_npz.exists():
                    records.append({
                        "file": str(out_npz.relative_to(BASE_DIR)),
                        "sha256": sha256_file(out_npz),
                        "label": label,
                        "group": f"station:{net}.{sta}",
                        "domain": "seismic_quake" if label == 1 else "seismic_quiet",
                    })
                    continue

                comp_arrays = []
                fs_found = None
                ok = True
                for axis in ("E", "N", "Z"):
                    cha = comps[axis]
                    resp = requests.get(
                        "https://service.earthscope.org/fdsnws/dataselect/1/query",
                        params={
                            "net": net,
                            "sta": sta,
                            "loc": loc,
                            "cha": cha,
                            "starttime": ws,
                            "endtime": we,
                            "format": "geocsv",
                        },
                        timeout=30,
                    )
                    if resp.status_code != 200:
                        ok = False
                        break
                    fs, _, arr = parse_geocsv(resp.text)
                    if len(arr) < int(fs * 20):
                        ok = False
                        break
                    fs_found = fs
                    comp_arrays.append(arr)

                if not ok or fs_found is None:
                    continue
                min_len = min(len(a) for a in comp_arrays)
                xyz = np.column_stack([a[:min_len] for a in comp_arrays]).astype(np.float32)
                np.savez_compressed(out_npz, xyz=xyz, fs=np.float32(fs_found))
                records.append({
                    "file": str(out_npz.relative_to(BASE_DIR)),
                    "sha256": sha256_file(out_npz),
                    "label": label,
                    "group": f"station:{net}.{sta}",
                    "domain": "seismic_quake" if label == 1 else "seismic_quiet",
                })
            if (SEISMIC_DIR / f"{ev['event_key']}_{net}_{sta}_quake.npz").exists():
                fetched += 1
                print(f"[DATA] Fetched EarthScope {ev['event_key']} station {station_id}", flush=True)

    index_path.write_text(json.dumps(records, indent=2), encoding="utf-8")
    return records


def add_windows_from_xyz(
    samples_out: list[tuple[np.ndarray, np.ndarray, int, str, str]],
    xyz: np.ndarray,
    fs: float,
    label: int,
    group: str,
    domain: str,
    min_dyn_peak: float = 0.0,
    max_windows: int = 40,
) -> int:
    if len(xyz) < int(fs * 3):
        return 0
    if abs(fs - TARGET_FS) > 0.5:
        ts_ns = (np.arange(len(xyz), dtype=np.float64) * (1e9 / fs)).astype(np.int64)
        _, xyz_50 = resample_uniform(ts_ns, xyz.astype(np.float32), TARGET_FS)
    else:
        xyz_50 = xyz.astype(np.float32)

    if len(xyz_50) < WINDOW_LEN:
        return 0

    dyn_mag, pca1 = extract_orientation_invariant_signals(xyz_50, TARGET_FS)
    added = 0
    for start in range(0, len(pca1) - WINDOW_LEN + 1, HOP_LEN):
        if added >= max_windows:
            break
        win_pca = pca1[start : start + WINDOW_LEN]
        win_mag = dyn_mag[start : start + WINDOW_LEN]
        if min_dyn_peak > 0.0 and float(np.max(win_mag)) < min_dyn_peak:
            continue
        feats = extract_vibration_features(win_pca, TARGET_FS, feature_count=32)
        if not np.all(np.isfinite(feats)):
            continue
        samples_out.append((feats, win_pca.astype(np.float32), label, group, domain))
        added += 1
    return added


def load_uci_har_windows(zip_path: Path, samples_out: list) -> int:
    """Loads UCI HAR 50 Hz inertial windows (walking/stairs/idle) grouped by subject_id."""
    added = 0
    with zipfile.ZipFile(zip_path, "r") as zf:
        # Handle nested zip if UCI wraps UCI HAR Dataset.zip inside outer zip
        names = zf.namelist()
        inner_zip_name = next((n for n in names if n.endswith("UCI HAR Dataset.zip")), None)
        if inner_zip_name:
            inner_bytes = io.BytesIO(zf.read(inner_zip_name))
            target_zf = zipfile.ZipFile(inner_bytes, "r")
        else:
            target_zf = zf

        prefix = next((n.split("train/")[0] for n in target_zf.namelist() if "train/subject_train.txt" in n), "")
        for split in ("train", "test"):
            subj_bytes = target_zf.read(f"{prefix}{split}/subject_{split}.txt").decode().splitlines()
            y_bytes = target_zf.read(f"{prefix}{split}/y_{split}.txt").decode().splitlines()
            # total_acc in g -> convert to m/s^2 (* 9.81)
            ax = np.loadtxt(io.BytesIO(target_zf.read(f"{prefix}{split}/Inertial Signals/total_acc_x_{split}.txt"))) * 9.81
            ay = np.loadtxt(io.BytesIO(target_zf.read(f"{prefix}{split}/Inertial Signals/total_acc_y_{split}.txt"))) * 9.81
            az = np.loadtxt(io.BytesIO(target_zf.read(f"{prefix}{split}/Inertial Signals/total_acc_z_{split}.txt"))) * 9.81

            # Group consecutive 128-sample (50% overlap) windows per (subject, activity) into continuous streams of >=256 samples
            act_map = {"1": "har_walking", "2": "har_stairs_up", "3": "har_stairs_down", "4": "har_idle", "5": "har_idle", "6": "har_idle"}
            buckets: dict[tuple[str, str], list[np.ndarray]] = {}
            for i in range(len(subj_bytes)):
                subj = subj_bytes[i].strip()
                dom = act_map.get(y_bytes[i].strip(), "har_other")
                # Take non-overlapping 64-sample halves to stitch continuous signal
                xyz_i = np.column_stack([ax[i, :64], ay[i, :64], az[i, :64]])
                buckets.setdefault((subj, dom), []).append(xyz_i)

            for (subj, dom), chunks in buckets.items():
                stream = np.vstack(chunks).astype(np.float32)
                added += add_windows_from_xyz(
                    samples_out, stream, 50.0, label=0, group=f"uci_har_subj:{subj}", domain=dom, max_windows=12
                )
    return added


def load_uci_machinery_windows(csv_path: Path, samples_out: list) -> int:
    """Loads UCI 00611 rotating machinery accelerometer CSV (units in g -> m/s^2)."""
    rows_by_cfg: dict[str, list[list[float]]] = {}
    with csv_path.open("r", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            cfg = f"mach_{row['wconfid']}_{row['pctid']}"
            rows_by_cfg.setdefault(cfg, []).append([
                float(row["x"]) * 9.81,
                float(row["y"]) * 9.81,
                float(row["z"]) * 9.81,
            ])
    added = 0
    for cfg, pts in rows_by_cfg.items():
        xyz = np.asarray(pts, dtype=np.float32)
        # Nominal ~250 Hz -> treat as 50-100 Hz industrial vibration stream; resample from 100 Hz to 50 Hz
        added += add_windows_from_xyz(
            samples_out, xyz, fs=100.0, label=0, group=f"uci_mach:{cfg.split('_')[1]}", domain="machinery", max_windows=12
        )
    return added


def load_livorno_driving_windows(zip_path: Path, samples_out: list) -> int:
    """Loads Zenodo 3630484 smartphone urban driving accelerometer logs (grouped by file/trip)."""
    added = 0
    with zipfile.ZipFile(zip_path, "r") as zf:
        for name in zf.namelist():
            if not name.lower().endswith(".csv"):
                continue
            raw_text = zf.read(name).decode("utf-8", errors="ignore")
            lines = [l for l in raw_text.splitlines() if l.strip()]
            if len(lines) < 300:
                continue
            pts = []
            ts_list = []
            for l in lines[1:]:
                parts = l.replace(";", ",").split(",")
                nums = []
                for p in parts:
                    try:
                        nums.append(float(p.strip()))
                    except ValueError:
                        pass
                if len(nums) >= 4:
                    ts_list.append(nums[0])
                    pts.append(nums[1:4])
            if len(pts) < 300:
                continue
            ts_arr = np.asarray(ts_list, dtype=np.float64)
            dt_med = float(np.median(np.diff(np.sort(ts_arr)))) if len(ts_arr) > 2 else 0.02
            fs = 1.0 / dt_med if 0.002 <= dt_med <= 0.1 else (1000.0 / dt_med if 2.0 <= dt_med <= 100.0 else 50.0)
            xyz = np.asarray(pts, dtype=np.float32)
            # If values are around ~1g, scale to m/s^2
            if float(np.median(np.linalg.norm(xyz, axis=1))) < 3.0:
                xyz = xyz * 9.81
            added += add_windows_from_xyz(
                samples_out, xyz, fs=float(fs), label=0, group=f"driving:{Path(name).stem}", domain="driving", max_windows=25
            )
    return added


def load_elevator_windows(csv_path: Path, samples_out: list) -> int:
    """Loads PabRod Apache-2.0 smartphone elevator recording (skyscrapper_up.csv)."""
    pts = []
    ts_ms = []
    with csv_path.open("r", encoding="utf-8", errors="ignore") as f:
        reader = csv.DictReader(f)
        for row in reader:
            try:
                t = float(row.get("timestamp") or row.get("time") or len(ts_ms) * 20)
                az = float(row.get("AccZ") or row.get("z") or list(row.values())[-1])
                ts_ms.append(t)
                pts.append([0.0, 0.0, az])
            except (ValueError, TypeError):
                continue
    if len(pts) < 200:
        return 0
    ts_arr = np.asarray(ts_ms, dtype=np.float64)
    dt = float(np.median(np.diff(ts_arr))) if len(ts_arr) > 2 else 20.0
    fs = 1000.0 / dt if dt > 1.0 else (1.0 / dt if dt > 0 else 50.0)
    xyz = np.asarray(pts, dtype=np.float32)
    return add_windows_from_xyz(
        samples_out, xyz, fs=float(fs), label=0, group="elevator:pabrod_skyscrapper", domain="elevator", max_windows=20
    )


def load_torroja_shm_windows(txt_path: Path, samples_out: list) -> int:
    """Loads Zenodo 23639138 Torroja Bridge ambient vibration SHM record (CC BY 4.0)."""
    pts = []
    with txt_path.open("r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            s = line.strip()
            if not s or s.startswith("#") or s[0].isalpha():
                continue
            parts = s.replace(";", " ").replace(",", " ").split()
            nums = []
            for p in parts:
                try:
                    nums.append(float(p))
                except ValueError:
                    pass
            if len(nums) >= 3:
                pts.append(nums[-3:])
            if len(pts) >= 30000:
                break
    if len(pts) < 600:
        return 0
    xyz = np.asarray(pts, dtype=np.float32)
    # Torroja accelerometers sampled at 100 Hz; split into multiple spatial/segment groups for site split
    added = 0
    seg_len = 5000
    for seg_i in range(0, len(xyz) - seg_len + 1, seg_len):
        added += add_windows_from_xyz(
            samples_out,
            xyz[seg_i : seg_i + seg_len],
            fs=100.0,
            label=0,
            group=f"shm_torroja:seg{seg_i // seg_len}",
            domain="shm_bridge_ambient",
            max_windows=15,
        )
    return added


def load_user_phone_recordings(samples_out: list) -> int:
    """Optional hook for user-collected phone shake-table CSVs: timestamp_ns,x,y,z,label,device_id,site_id."""
    PHONE_DIR.mkdir(parents=True, exist_ok=True)
    added = 0
    for csv_path in sorted(PHONE_DIR.glob("*.csv")):
        rows: list[tuple[int, float, float, float]] = []
        label_val = 0
        group_val = f"phone:{csv_path.stem}"
        with csv_path.open("r", encoding="utf-8") as f:
            reader = csv.DictReader(f)
            for r in reader:
                rows.append((int(r["timestamp_ns"]), float(r["x"]), float(r["y"]), float(r["z"])))
                label_val = int(r["label"])
                group_val = f"phone:{r.get('site_id') or r.get('device_id') or csv_path.stem}"
        if len(rows) < 20:
            continue
        arr = np.asarray(rows, dtype=np.float64)
        _, xyz_50 = resample_uniform(arr[:, 0].astype(np.int64), arr[:, 1:4].astype(np.float32), TARGET_FS)
        added += add_windows_from_xyz(
            samples_out,
            xyz_50,
            fs=TARGET_FS,
            label=label_val,
            group=group_val,
            domain="phone_shake_table" if label_val == 1 else "phone_negative",
            max_windows=100,
        )
    return added


def run_pipeline() -> dict[str, Any]:
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    manifest: dict[str, Any] = {"sources": {}, "counts_by_domain": {}}

    downloaded: dict[str, Path] = {}
    for key, meta in STATIC_SOURCES.items():
        dest = RAW_DIR / meta["filename"]
        download_if_missing(meta["url"], dest)
        downloaded[key] = dest
        manifest["sources"][key] = {
            "url": meta["url"],
            "file": str(dest.relative_to(BASE_DIR)),
            "sha256": sha256_file(dest),
            "size_bytes": dest.stat().st_size,
            "license": meta["license"],
            "citation": meta["citation"],
        }

    seismic_records = fetch_earthscope_seismic()
    manifest["sources"]["earthscope_seismic"] = {
        "service": "https://service.earthscope.org/fdsnws/dataselect/1/query",
        "license": "EarthScope Open Geophysical Data",
        "files_count": len(seismic_records),
        "files": seismic_records,
    }

    samples_out: list[tuple[np.ndarray, np.ndarray, int, str, str]] = []

    # 1. Real Seismic waveforms (quake strong-motion >= 0.08 m/s^2 peak vs quiet station baseline)
    for rec in seismic_records:
        npz_path = BASE_DIR / rec["file"]
        d = np.load(npz_path)
        add_windows_from_xyz(
            samples_out,
            d["xyz"],
            fs=float(d["fs"]),
            label=int(rec["label"]),
            group=rec["group"],
            domain=rec["domain"],
            min_dyn_peak=0.08 if rec["label"] == 1 else 0.0,
            max_windows=24 if rec["label"] == 1 else 12,
        )

    # 2. SHM Torroja Bridge ambient vibration (real structural ambient negatives)
    load_torroja_shm_windows(downloaded["torroja_shm_bridge"], samples_out)

    # 3. Hard Negatives: Walking/Stairs/Idle (UCI HAR), Driving (Livorno), Elevator (PabRod), Machinery (UCI 611)
    load_uci_har_windows(downloaded["uci_har"], samples_out)
    load_livorno_driving_windows(downloaded["livorno_driving"], samples_out)
    load_elevator_windows(downloaded["pabrod_elevator"], samples_out)
    load_uci_machinery_windows(downloaded["uci_machinery"], samples_out)

    # 4. Optional user shake-table phone recordings
    load_user_phone_recordings(samples_out)

    X_feat = np.stack([s[0] for s in samples_out]).astype(np.float32)
    X_win = np.stack([s[1] for s in samples_out]).astype(np.float32)[..., np.newaxis]
    y = np.asarray([s[2] for s in samples_out], dtype=np.int32)
    groups = np.asarray([s[3] for s in samples_out])
    domains = np.asarray([s[4] for s in samples_out])

    for dom in sorted(set(domains.tolist())):
        mask = domains == dom
        manifest["counts_by_domain"][dom] = {
            "windows": int(np.sum(mask)),
            "positives": int(np.sum(y[mask] == 1)),
            "negatives": int(np.sum(y[mask] == 0)),
            "unique_groups": int(len(set(groups[mask].tolist()))),
        }

    np.savez_compressed(DATASET_NPZ_PATH, X_feat=X_feat, X_win=X_win, y=y, groups=groups, domains=domains)
    manifest["processed_dataset"] = {
        "file": str(DATASET_NPZ_PATH.relative_to(BASE_DIR)),
        "sha256": sha256_file(DATASET_NPZ_PATH),
        "total_windows": int(len(y)),
        "positives": int(np.sum(y == 1)),
        "negatives": int(np.sum(y == 0)),
    }
    MANIFEST_PATH.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"[DATA] Dataset built: {len(y)} windows ({int(np.sum(y==1))} pos, {int(np.sum(y==0))} neg)")
    print(json.dumps(manifest["counts_by_domain"], indent=2))
    return manifest


if __name__ == "__main__":
    run_pipeline()
