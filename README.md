# OrbitRoute

**Operational Orbital Intelligence** — A real-time, multi-constellation LEO satellite routing and energy-aware telemetry simulator built with Python (FastAPI), Skyfield, NetworkX, and Three.js / Globe.gl.

OrbitRoute propagates live CelesTrak orbital elements (OMM JSON) to model dynamic inter-satellite link (ISL) graphs, evaluates line-of-sight geometry and solar eclipse states, and compares **Latency-Only (Baseline)** vs. **Energy-Aware** Dijkstra routing in an interactive 3D mission-control dashboard.

---

## Features

- **Live Orbital Propagation:** Fetches and propagates real-time Starlink, OneWeb, Space Stations, and GPS constellations using `skyfield` (`SGP4`) and `de421.bsp` ephemeris data.
- **Line-of-Sight & Eclipse Modeling:** Computes 3D Earth-occluded line-of-sight (LOS) links using `scipy.spatial.cKDTree` spatial indexing and real solar illumination (`is_sunlit`) to estimate spacecraft power states.
- **Energy-Aware Routing Engine:** Compares standard minimum-latency Dijkstra paths against a tunable energy-aware cost function that penalizes low-battery and eclipsed nodes.
- **Interactive 3D Mission Control (`frontend/`):**
  - **Overview:** System status and constellation summary.
  - **Live Router:** Realistic textured 3D Earth (Globe.gl / Three.js) with day/night sun terminator lighting, constellation cloud toggle, and a 90-minute orbital time-scrubber.
  - **Telemetry:** Side-by-side latency/battery deltas and hop-by-hop timelines with **Simulate Node Failure** fault-tolerance rerouting.
  - **Benchmarks:** 90-minute multi-city validation table, corridor filters, Pareto tradeoff scatter plot, and CSV export.

---

## 90-Minute Multi-City Validation Results

From `leo_routing_benchmark.csv` (30 snapshots across 3 intercontinental corridors):

| Metric | Value |
| :--- | :--- |
| **Connected Snapshots** | `30 / 30` (100% availability) |
| **Average Latency Overhead** | `+5.08 ms` (energy-aware vs. baseline) |
| **Average Weakest-Link Battery Gain** | `+20.7%` |

| Corridor | Connected | Avg Latency Δ | Avg Min-Battery Gain |
| :--- | :---: | :---: | :---: |
| **Kolkata → New York** | 10 / 10 | `+3.89 ms` | `+23.0%` |
| **London → Tokyo** | 10 / 10 | `+0.77 ms` | `+11.8%` |
| **Sydney → New York** | 10 / 10 | `+10.56 ms` | `+27.2%` |

---

## Tech Stack

- **Backend:** Python, FastAPI, Uvicorn, Skyfield, SGP4, NetworkX, SciPy (`cKDTree`), NumPy, Pandas
- **Frontend:** HTML5, CSS3, Vanilla JavaScript, Three.js, Globe.gl, Chart.js
- **Data:** CelesTrak OMM JSON (`starlink.json`, `oneweb.json`, `stations.json`, `gps.json`), JPL `de421.bsp`

---

## Getting Started

1. **Clone the repository**
   ```bash
   git clone [https://github.com/rahi4403/AstroArchive.git](https://github.com/rahi4403/AstroArchive.git)
   cd AstroArchive

---

## UI Landing Page


<img width="1892" height="877" alt="image" src="https://github.com/user-attachments/assets/299bde62-f052-4931-8900-cfd8bcef22d7" />


---


## Deployed Link
https://orbitroute-frontend-7ewk.vercel.app/
